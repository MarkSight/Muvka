/**
 * 小说骨架分段编排：完整章节/事件 → 隔离 Skill → 文档 owner 原子保存正文与检查点。
 * 持久化只经 documentCommands；generationStream 是可重建展示，数据库进度是续接依据。
 * 人工编辑或来源变化即停止，后台任务失败不回滚已成功保存的段。
 */
import { createHash } from "node:crypto";
import { SKELETON_PROGRESS_FORMAT, skeletonProgress } from "@/lib/skeletonProgress";
import { LlmExecutionError } from "@markartland/agent";
import type { LlmStreamHandlers, ProjectStateAccess } from "@markartland/agent";
import {
  type MarkArtLandDb,
  and,
  chapterEvents,
  chapters,
  eq,
  projects,
  scriptWorkspaces,
} from "@markartland/db";
import { projectChangeResult } from "@markartland/shared";
import type { TaskRow } from "@markartland/tasks";
import { asc } from "drizzle-orm";
import { z } from "zod";
import { saveScriptWorkspace } from "./dataObjects/documentCommands";
import { createDocumentPreviewDecoder } from "./documentPreview";
import { generationStream } from "./generationStream";

export interface SkeletonGenerationStage {
  key: string;
  kind: "source" | "plan" | "episodes" | "overview";
  source?: string;
  episodes?: number[];
}

export interface BackgroundDocumentSkillInput {
  projectId: string;
  taskId: string;
  skill: string;
  task: string;
  signal: AbortSignal;
  episodeId?: string;
  workflowTarget?: { kind: string; id?: string };
  writeGuard: (kind: string, data: Record<string, unknown>, action?: string) => string | null;
  stateOverride?: Pick<ProjectStateAccess, "read" | "write">;
  generationStage?: SkeletonGenerationStage;
  skillStreamHandlers?: LlmStreamHandlers;
}

const episodeSource = z.object({
  episode: z.number().int().positive(),
  chapterIds: z.array(z.string()).min(1),
});
const episodeOutput = z.object({
  episode: z.number().int().positive(),
  content: z.string().trim().min(1),
});
const stepSchema = z.object({
  key: z.string(),
  kind: z.enum(["source", "plan", "episodes", "overview"]),
  content: z.string(),
  episodeSources: z.array(episodeSource).optional(),
  episodes: z.array(episodeOutput).optional(),
});
const progressSchema = z.object({
  format: z.literal(SKELETON_PROGRESS_FORMAT),
  inputHash: z.string(),
  contentHash: z.string(),
  completed: z.boolean(),
  total: z.number().int().positive(),
  steps: z.array(stepSchema),
});
type Step = z.infer<typeof stepSchema>;
type Progress = z.infer<typeof progressSchema>;

const SOURCE_SEGMENT_CHARACTERS = 16000;
const EPISODES_PER_STAGE = 5;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function workspace(db: MarkArtLandDb, projectId: string) {
  return db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, "skeleton")))
    .get();
}

export function isSkeletonComplete(db: MarkArtLandDb, projectId: string): boolean {
  const row = workspace(db, projectId);
  return Boolean(row?.content.trim()) && (skeletonProgress(row?.structured)?.completed ?? true);
}

function sourceMaterial(db: MarkArtLandDb, projectId: string) {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  const sourceChapters = db
    .select()
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapters.id))
    .all();
  const events = db
    .select()
    .from(chapterEvents)
    .where(eq(chapterEvents.projectId, projectId))
    .orderBy(asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
  return {
    project,
    chapters: sourceChapters.map((chapter) => ({
      ...chapter,
      events: events.filter((event) => event.chapterId === chapter.id),
    })),
  };
}

function render(steps: Step[], completed: boolean): string {
  const episodes = steps
    .flatMap((step) => step.episodes ?? [])
    .sort((a, b) => a.episode - b.episode);
  if (completed)
    return [
      steps.find((step) => step.kind === "overview")?.content,
      ...episodes.map((episode) => episode.content),
    ]
      .filter(Boolean)
      .join("\n\n");
  return steps
    .map((step) =>
      step.episodes ? step.episodes.map((episode) => episode.content).join("\n\n") : step.content,
    )
    .join("\n\n");
}

/** 段级重试退避基准：第一次重试等 5s，之后指数翻倍。 */
const STAGE_RETRY_BASE_DELAY_MS = 5_000;
/** 段级重试退避上限：重试间隔最多 60s，避免确定性故障时热旋转。 */
const STAGE_RETRY_MAX_DELAY_MS = 60_000;

/**
 * 段级重试的可注入暂停；测试传立即 resolve 的实现跳过真实等待。
 * 实现方应在暂停期间响应 `signal`（取消要能及时退出）。
 */
export interface SkeletonStageRetryOptions {
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** 可被取消打断的暂停；用户暂停/掉线时要能及时退出重试循环。 */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish() {
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener("abort", finish);
  });
}

/**
 * 段级重试的停止错误（2026-10-10 用户裁决）：只有取消、预算耗尽与「输入本身有问题」
 * 不重试。来源变更类错误由骨架来源锁预防（见设计文档 D-004），若仍发生说明锁被绕过，
 * 重试无意义，快速失败并保留原因；其余错误（含普通异常）按指数退避重跑同一段。
 */
function isSkeletonStopError(error: unknown): boolean {
  if (error instanceof LlmExecutionError) {
    return (
      error.code === "budget_exhausted" ||
      error.code === "cancelled" ||
      error.code === "deterministic_input_error"
    );
  }
  return (
    error instanceof Error &&
    (error.message === "skeleton_source_changed" || error.message === "skeleton_content_changed")
  );
}

/**
 * 每段工具提交即经文档 owner 落库，新的 worker 读取检查点继续。
 * 模型/凭证由 runBackgroundAgentSkill 按项目解析；用途 isolated_skill，结构化段以本模块 schema 校验。
 * 单段沿用既有模型输出/调用预算与 900 秒 Skill 上限；signal 来自 TaskCenter，不消耗额外修复调用。
 * 段级弹性重试（D-003）：除取消/预算/来源变更外，单段失败按指数退避重跑同一段，不限次数；
 * 已保存段落由检查点保护，不会重复写库。测试可经 `options.pause` 注入零等待。
 */
export async function runSkeletonGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  skill: string,
  runSkill: (input: BackgroundDocumentSkillInput) => Promise<unknown>,
  options?: SkeletonStageRetryOptions,
): Promise<void> {
  const material = sourceMaterial(db, task.projectId);
  if (!material.project || !material.chapters.length) throw new Error("story_source_required");
  const sourceIdentity = () => {
    const current = sourceMaterial(db, task.projectId);
    // 项目更新时间也会随保存推进，只比较实际影响生成的配置。
    const { updatedAt: _updatedAt, ...configuration } = current.project ?? {};
    return hash(
      JSON.stringify({
        configuration,
        chapters: current.chapters,
        skill,
        format: SKELETON_PROGRESS_FORMAT,
      }),
    );
  };
  const inputHash = sourceIdentity();
  const sources: string[] = [];
  for (const chapter of material.chapters) {
    // 按 Unicode 码点切片，不删字段，不截断原文；同一章的全文不再复制到每个事件。
    const characters = Array.from(JSON.stringify(chapter));
    for (let start = 0; start < characters.length; start += SOURCE_SEGMENT_CHARACTERS)
      sources.push(characters.slice(start, start + SOURCE_SEGMENT_CHARACTERS).join(""));
  }
  const episodeCount = material.project.episodeCount;
  const stages: SkeletonGenerationStage[] = sources.map((source, index) => ({
    key: `source:${index}`,
    kind: "source",
    source,
  }));
  stages.push({ key: "plan", kind: "plan" });
  for (let first = 1; first <= episodeCount; first += EPISODES_PER_STAGE)
    stages.push({
      key: `episodes:${first}`,
      kind: "episodes",
      episodes: Array.from(
        { length: Math.min(EPISODES_PER_STAGE, episodeCount - first + 1) },
        (_, index) => first + index,
      ),
    });
  stages.push({ key: "overview", kind: "overview" });
  let row = workspace(db, task.projectId);
  let progress: Progress = row?.structured.skeletonGeneration
    ? progressSchema.parse(row.structured.skeletonGeneration)
    : {
        format: SKELETON_PROGRESS_FORMAT,
        inputHash,
        contentHash: hash(row?.content ?? ""),
        completed: false,
        total: stages.length,
        steps: [],
      };
  function assertCurrent() {
    signal.throwIfAborted();
    if (sourceIdentity() !== inputHash || progress.inputHash !== inputHash)
      throw new Error("skeleton_source_changed");
    const current = workspace(db, task.projectId);
    if (current?.version !== row?.version || hash(current?.content ?? "") !== progress.contentHash)
      throw new Error("skeleton_content_changed");
  }
  assertCurrent();
  const pause = options?.pause ?? ((ms: number, abort: AbortSignal) => delay(ms, abort));
  const key = `skeleton:${task.projectId}`;
  generationStream.begin(task.projectId, key);
  generationStream.appendText(task.projectId, key, row?.content ?? "");
  try {
    for (const stage of stages) {
      assertCurrent();
      if (progress.steps.some((step) => step.key === stage.key)) continue;
      let committed = false;
      // 段级弹性重试（D-003）：除取消/预算/来源变更外，单段失败按指数退避重跑同一段，
      // 不限次数；段级状态（active、预览解码器）每次尝试重置，已保存段落不受影响。
      for (let attempt = 0; ; attempt++) {
        let active = true;
        generationStream.setLiveStage(task.projectId, key, {
          kind: stage.kind,
          position: progress.steps.length + 1,
          total: stages.length,
          episodes: stage.episodes,
          state: "thinking",
        });
        const decoders = new Map<string, ReturnType<typeof createDocumentPreviewDecoder>>();
        const live = (callback: () => void) => {
          if (active && !committed && !signal.aborted) callback();
        };
        const plan = progress.steps.find((step) => step.kind === "plan");
        const chapterIds = new Set(
          stage.episodes?.flatMap(
            (episode) =>
              plan?.episodeSources?.find((source) => source.episode === episode)?.chapterIds ?? [],
          ) ?? [],
        );
        const stageChapters =
          stage.kind === "episodes"
            ? material.chapters.filter((chapter) => chapterIds.has(chapter.id))
            : [];
        const instruction =
          stage.kind === "source"
            ? "分析本段全部原文与事件，逐项保留因果、人物关系、伏笔、引用和改编依据，输出本段详细分析与局部骨架。不要生成整部剧或压缩来源。source 是完整序列的一片，跨片内容留待下一片衔接。"
            : stage.kind === "plan"
              ? `根据已经保存的全部 source 分析安排 ${episodeCount} 集。写 content 为故事核、人物弧、三幕与分集决策的完整规划；structured.episodeSources=[{episode,chapterIds}] 必须覆盖每集和所有真实章节。只写规划，不生成全篇逐集正文。`
              : stage.kind === "episodes"
                ? `只展开本批 ${stage.episodes?.join("、")} 集，依据原文及已保存分析保留剧情细节、人物弧、反转、来源与集末钩子。structured.episodes=[{episode,content}]，每集 content 必须含规范要求的逐集内容；content 可作本批标题。不要重写其他集。`
                : "只生成全局故事核、隐线、三幕、全局删减决策和付费卡点，依据已保存规划及全部分集成果核对一致性。只写 content，不重复生成分集正文；宿主会无损拼接已保存各集。";
        const prior =
          stage.kind === "source"
            ? progress.steps.slice(-1)
            : stage.kind === "episodes"
              ? [plan, ...progress.steps.filter((step) => step.kind === "episodes").slice(-1)]
              : progress.steps;
        const writeGuard: BackgroundDocumentSkillInput["writeGuard"] = (kind, data, action) =>
          kind === "script_workspace" &&
          data.kind === "skeleton" &&
          (action === undefined || action === "upsert")
            ? null
            : "background_generation_write_out_of_scope";
        try {
          await runSkill({
            projectId: task.projectId,
            taskId: task.id,
            skill,
            signal,
            generationStage: stage,
            skillStreamHandlers: {
              onTextDelta: (delta) =>
                live(() => {
                  if (!decoders.size) generationStream.appendPreview(task.projectId, key, delta);
                }),
              onReasoningDelta: (delta) =>
                live(() => generationStream.appendReasoning(task.projectId, key, delta)),
              onToolInputStart: (event) =>
                live(() => {
                  if (event.name !== "write_project_state") {
                    if (event.name === "read_project_state")
                      generationStream.setLiveState(task.projectId, key, "reading");
                    return;
                  }
                  generationStream.setLiveState(task.projectId, key, "writing");
                  generationStream.replacePreview(task.projectId, key, "");
                  decoders.set(
                    event.id,
                    createDocumentPreviewDecoder(stage.kind === "episodes", (delta) =>
                      generationStream.appendPreview(task.projectId, key, delta),
                    ),
                  );
                }),
              onToolInputDelta: (event) => live(() => decoders.get(event.id)?.feed(event.delta)),
            },
            task: [
              `【骨架分段协议】阶段 ${stage.key}，已保存 ${progress.steps.length}/${stages.length}。本次只提交这一段，不能按一般流程生成整份骨架。`,
              instruction,
              `项目配置：${JSON.stringify(material.project)}`,
              `章节目录：${JSON.stringify(material.chapters.map(({ id, index, title }) => ({ id, index, title })))}`,
              `已保存的衔接内容（完整段落）：${JSON.stringify(prior)}`,
              stage.source ? `本段完整来源：${stage.source}` : "",
              stageChapters.length ? `本批完整来源：${JSON.stringify(stageChapters)}` : "",
              "调用一次 write_project_state({kind:'script_workspace',action:'upsert',data:{kind:'skeleton',content,structured?}})。工具成功即停止。本次 data 仅含当前段，宿主负责拼接和检查点保存。",
            ]
              .filter(Boolean)
              .join("\n"),
            writeGuard,
            stateOverride: {
              read: async (kind, query = {}) => {
                if (kind === "script_workspace")
                  return {
                    kind: "skeleton",
                    generationStage: stage,
                    saved: progress.steps.length,
                    total: stages.length,
                    content: row?.content
                      ? "已保存内容见本次任务中的衔接段落；可用 query.stepKey 读取指定完整段。"
                      : "",
                    steps: query.stepKey
                      ? progress.steps.filter((step) => step.key === query.stepKey)
                      : [],
                  };
                if (kind === "chapters")
                  return material.chapters.map(
                    ({ events: _events, content: _content, ...chapter }) => chapter,
                  );
                if (kind === "chapter_events")
                  return stage.source ? { source: stage.source } : { chapters: stageChapters };
                return { error: "skeleton_stage_read_out_of_scope" };
              },
              write: async (kind, data, action) => {
                if (!active || committed) return { error: "skeleton_stage_already_closed" };
                const guardError = writeGuard(kind, data, action);
                if (guardError) return { error: guardError };
                assertCurrent();
                if (typeof data.content !== "string" || !data.content.trim())
                  return { error: "generated_content_missing" };
                const step: Step = { key: stage.key, kind: stage.kind, content: data.content };
                const structured = data.structured as Record<string, unknown> | undefined;
                if (stage.kind === "plan") {
                  const parsed = z.array(episodeSource).safeParse(structured?.episodeSources);
                  const ids = new Set(material.chapters.map((chapter) => chapter.id));
                  if (
                    !parsed.success ||
                    parsed.data.length !== episodeCount ||
                    parsed.data.some(
                      (source, index) =>
                        source.episode !== index + 1 ||
                        source.chapterIds.some((id) => !ids.has(id)),
                    ) ||
                    material.chapters.some(
                      (chapter) =>
                        !parsed.data.some((source) => source.chapterIds.includes(chapter.id)),
                    )
                  )
                    return { error: "skeleton_episode_sources_invalid" };
                  step.episodeSources = parsed.data;
                }
                if (stage.kind === "episodes") {
                  const parsed = z.array(episodeOutput).safeParse(structured?.episodes);
                  if (
                    !parsed.success ||
                    parsed.data.length !== stage.episodes?.length ||
                    parsed.data.some(
                      (episode, index) => episode.episode !== stage.episodes?.[index],
                    )
                  )
                    return { error: "skeleton_episode_output_invalid" };
                  step.episodes = parsed.data;
                }
                const nextSteps = [...progress.steps, step];
                const completed = stage.kind === "overview" && nextSteps.length === stages.length;
                const content = render(nextSteps, completed);
                const next = {
                  ...progress,
                  steps: nextSteps,
                  completed,
                  contentHash: hash(content),
                };
                generationStream.setLiveState(task.projectId, key, "saving");
                const result = saveScriptWorkspace(
                  db,
                  {
                    projectId: task.projectId,
                    actor: "worker",
                    source: "task",
                    operationId: `${task.id}:${stage.key}`,
                    expectedVersion: row?.version,
                  },
                  {
                    kind: "skeleton",
                    content,
                    structured: { ...row?.structured, skeletonGeneration: next },
                  },
                );
                if (!result.ok) return { error: result.code };
                row = result.value;
                progress = next;
                committed = true;
                generationStream.replaceText(task.projectId, key, content);
                return projectChangeResult(result.changes, {
                  ok: true,
                  version: result.version,
                  completed,
                  saved: nextSteps.length,
                  total: stages.length,
                });
              },
            },
          });
          signal.throwIfAborted();
          if (!committed) throw new Error("generated_content_missing");
          break;
        } catch (error) {
          if (signal.aborted || isSkeletonStopError(error)) throw error;
          await pause(
            Math.min(STAGE_RETRY_BASE_DELAY_MS * 2 ** attempt, STAGE_RETRY_MAX_DELAY_MS),
            signal,
          );
        } finally {
          active = false;
        }
      }
    }
    if (!progress.completed) throw new Error("generated_content_missing");
    generationStream.finish(task.projectId, key);
  } catch (error) {
    generationStream.fail(
      task.projectId,
      key,
      error instanceof Error ? error.message : "skeleton_generation_failed",
    );
    throw error;
  }
}
