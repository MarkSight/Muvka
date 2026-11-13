/**
 * 小说骨架分段编排：完整章节/事件 → 隔离 Skill → 文档 owner 原子保存正文与检查点。
 * 持久化只经 documentCommands；generationStream 是可重建展示，数据库进度是续接依据。
 * 人工编辑或来源变化即停止，后台任务失败不回滚已成功保存的段。
 *
 * 被 `lib/server/diagnosticCodeRegistry.test.ts` 按源码文本扫描：`throw new Error("…")` 的码位是
 * 用户可见的失败原因（必须登记三语白话），`stateOverride.read` 的 `{ error: … }` 是工具返回值（可豁免）。
 * 改这两处字面量前先看那个测试的红名单。
 */
import { createHash } from "node:crypto";
import { SKELETON_PROGRESS_FORMAT, skeletonProgress } from "@/lib/skeletonProgress";
import { LlmExecutionError } from "@muvka/agent";
import type { LlmStreamHandlers, ProjectStateAccess } from "@muvka/agent";
import {
  type MuvkaDb,
  and,
  chapterEvents,
  chapters,
  eq,
  projects,
  scriptWorkspaces,
} from "@muvka/db";
import { projectChangeResult } from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { asc } from "drizzle-orm";
import { z } from "zod";
import { saveScriptWorkspace } from "./dataObjects/documentCommands";
import { createDocumentPreviewDecoder } from "./documentPreview";
import { generationStream } from "./generationStream";

import {
  EPISODES_PER_STAGE,
  PLANNING_OUTPUT_CHARACTERS,
  SKELETON_READ_CHARACTERS,
  type SkeletonGenerationStage,
  planningStages,
  splitStage,
} from "./skeletonPlanning";
export type { SkeletonGenerationStage } from "./skeletonPlanning";

const stageKind = z.enum([
  "source",
  "plan",
  "episodes",
  "overview",
  "plan_notes",
  "plan_merge",
  "plan_structure",
  "plan_assignment",
  "overview_notes",
  "overview_merge",
]);
const stageSchema = z.object({
  key: z.string().min(1),
  kind: stageKind,
  sourceRange: z
    .object({
      index: z.number().int().nonnegative(),
      offset: z.number().int().nonnegative(),
      limit: z.number().int().positive(),
    })
    .optional(),
  episodes: z.array(z.number().int().positive()).optional(),
  refs: z
    .array(
      z.object({
        key: z.string(),
        offset: z.number().int().nonnegative(),
        limit: z.number().int().positive(),
      }),
    )
    .optional(),
  children: z.array(z.string()).optional(),
  pageSize: z.number().int().positive().optional(),
  auxiliary: z.boolean().optional(),
});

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
  storyboardRepair?: {
    episodeId: string;
    sourceFingerprint: string;
    onCommitted: (kind: "storyboards" | "workspace") => void;
  };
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
  kind: stageKind,
  auxiliary: z.boolean().optional(),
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
  stages: z.array(stageSchema).optional(),
  attempts: z
    .record(
      z.string(),
      z.object({
        count: z.number().int().nonnegative(),
        reason: z.enum(["context_limit", "model_unavailable", "generation_failed"]).optional(),
      }),
    )
    .optional(),
});
type Step = z.infer<typeof stepSchema>;
type Progress = z.infer<typeof progressSchema>;

const SOURCE_SEGMENT_CHARACTERS = 16000;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function workspace(db: MuvkaDb, projectId: string) {
  return db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, "skeleton")))
    .get();
}

export function isSkeletonComplete(db: MuvkaDb, projectId: string): boolean {
  const row = workspace(db, projectId);
  return Boolean(row?.content.trim()) && (skeletonProgress(row?.structured)?.completed ?? true);
}

function sourceMaterial(db: MuvkaDb, projectId: string) {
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

function render(allSteps: Step[], completed: boolean): string {
  const steps = allSteps.filter((step) => !step.auxiliary);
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
 * 段级重试的停止错误（2026-10-10 产品决策）：只有取消、预算耗尽与「输入本身有问题」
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
  db: MuvkaDb,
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
  const sourceStages: SkeletonGenerationStage[] = sources.map((source, index) => ({
    key: `source:${index}`,
    kind: "source",
    source,
    sourceRange: { index, offset: 0, limit: Array.from(source).length },
  }));
  let row = workspace(db, task.projectId);
  let progress: Progress = row?.structured.skeletonGeneration
    ? progressSchema.parse(row.structured.skeletonGeneration)
    : {
        format: SKELETON_PROGRESS_FORMAT,
        inputHash,
        contentHash: hash(row?.content ?? ""),
        completed: false,
        total: sources.length + Math.ceil(episodeCount / EPISODES_PER_STAGE) + 2,
        steps: [],
      };
  const stages: SkeletonGenerationStage[] = (progress.stages ?? sourceStages).map((stage) => ({
    ...stage,
    source:
      stage.sourceRange && !stage.children
        ? Array.from(sources[stage.sourceRange.index] ?? "")
            .slice(stage.sourceRange.offset, stage.sourceRange.offset + stage.sourceRange.limit)
            .join("")
        : undefined,
  }));
  const done = (key: string) => progress.steps.find((step) => step.key === key);
  function requiredStep(key: string): Step {
    const step = done(key);
    if (!step) throw new Error("skeleton_stage_dependency_missing");
    return step;
  }
  const ref = (key: string) => ({ key, offset: 0, limit: PLANNING_OUTPUT_CHARACTERS });
  const batches = (kind: "episodes" | "plan_assignment", prefix: string) => {
    const result: SkeletonGenerationStage[] = [];
    for (let first = 1; first <= episodeCount; first += EPISODES_PER_STAGE)
      result.push({
        key: `${prefix}:${first}`,
        kind,
        episodes: Array.from(
          { length: Math.min(EPISODES_PER_STAGE, episodeCount - first + 1) },
          (_, i) => first + i,
        ),
        refs: [ref(done("plan") ? "plan" : "plan:structure")],
      });
    return result;
  };
  function extendStages() {
    if (
      sourceStages.every((stage) => done(stage.key)) &&
      !stages.some((stage) => stage.key === "plan")
    ) {
      const planning = planningStages(
        "plan",
        done("plan")
          ? [requiredStep("plan")]
          : sourceStages.map((stage) => requiredStep(stage.key)),
      );
      const next: SkeletonGenerationStage[] = [...planning.stages];
      if (!done("plan"))
        next.push(
          { key: "plan:structure", kind: "plan_structure", refs: [ref(planning.root)] },
          ...batches("plan_assignment", "plan:assign"),
        );
      next.push({
        key: "plan",
        kind: "plan",
        children: done("plan")
          ? []
          : [
              "plan:structure",
              ...batches("plan_assignment", "plan:assign").map((stage) => stage.key),
            ],
      });
      const episodes = batches("episodes", "episodes").map((stage) => ({
        ...stage,
        refs: [ref(done("plan") ? planning.root : "plan:structure")],
      }));
      stages.push(...next, ...episodes);
    }
    const episodeStages = stages.filter((stage) => stage.kind === "episodes" && !stage.auxiliary);
    if (
      episodeStages.length &&
      episodeStages.every((stage) => done(stage.key)) &&
      !stages.some((stage) => stage.key === "overview")
    ) {
      const planning = planningStages(
        "overview",
        episodeStages.map((stage) => ({ key: stage.key, content: referenceText(stage.key) })),
      );
      stages.push(...planning.stages, {
        key: "overview",
        kind: "overview",
        refs: [ref(planning.root), ref(done("plan:structure") ? "plan:structure" : "plan")],
      });
    }
    progress.stages = stages;
    progress.total = stages.length + (stages.some((stage) => stage.key === "overview") ? 0 : 1);
  }
  function referenceText(key: string) {
    const step = done(key);
    return step?.episodes
      ? step.episodes.map((episode) => episode.content).join("\n\n")
      : (step?.content ?? "");
  }
  function referenceContent(stage: SkeletonGenerationStage) {
    return (stage.refs ?? []).map((reference) => ({
      key: reference.key,
      offset: reference.offset,
      content: Array.from(referenceText(reference.key))
        .slice(reference.offset, reference.offset + reference.limit)
        .join(""),
    }));
  }
  function saveProgress(nextSteps: Step[], operation: string, completed = false) {
    assertCurrent();
    const content = render(nextSteps, completed);
    const next = {
      ...progress,
      stages: stages.map(({ source: _source, ...stage }) => stage),
      steps: nextSteps,
      completed,
      contentHash: hash(content),
    };
    const result = saveScriptWorkspace(
      db,
      {
        projectId: task.projectId,
        actor: "worker",
        source: "task",
        operationId: `${task.id}:${operation}`,
        expectedVersion: row?.version,
      },
      { kind: "skeleton", content, structured: { ...row?.structured, skeletonGeneration: next } },
    );
    if (!result.ok) throw new Error(result.code);
    row = result.value;
    progress = next;
    generationStream.replaceText(task.projectId, key, content);
    return result;
  }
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
    for (let index = 0; index < stages.length; index++) {
      extendStages();
      const stage = stages[index];
      if (!stage) throw new Error("skeleton_stage_dependency_missing");
      assertCurrent();
      if (progress.steps.some((step) => step.key === stage.key)) continue;
      if (stage.children) {
        const children = stage.children.map((child) => requiredStep(child));
        const step: Step = {
          key: stage.key,
          kind: stage.kind,
          auxiliary: stage.auxiliary,
          content: children.map((child) => child.content).join("\n\n"),
        };
        if (stage.kind === "plan" || stage.kind === "plan_assignment") {
          step.episodeSources = children.flatMap((child) => child.episodeSources ?? []);
          if (
            stage.kind === "plan" &&
            material.chapters.some(
              (chapter) =>
                !step.episodeSources?.some((source) => source.chapterIds.includes(chapter.id)),
            )
          )
            throw new Error("skeleton_episode_sources_invalid");
        }
        if (stage.kind === "episodes")
          step.episodes = children.flatMap((child) => child.episodes ?? []);
        saveProgress([...progress.steps, step], `${stage.key}:assemble`);
        extendStages();
        continue;
      }
      let committed = false;
      // 段级弹性重试（D-003）：除取消/预算/来源变更外，单段失败按指数退避重跑同一段，
      // 不限次数；段级状态（active、预览解码器）每次尝试重置，已保存段落不受影响。
      for (let attempt = 0; ; attempt++) {
        let active = true;
        const record = progress.attempts?.[stage.key];
        const attemptCount = (record?.count ?? 0) + 1;
        progress.attempts = {
          ...progress.attempts,
          [stage.key]: { count: attemptCount, reason: record?.reason },
        };
        generationStream.setLiveStage(task.projectId, key, {
          kind: stage.kind,
          position: progress.steps.length + 1,
          total: progress.total,
          taskId: task.id,
          saved: progress.steps.length,
          attempt: attemptCount,
          retryReason: record?.reason,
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
            ? "分析本段全部原文与事件，逐项保留因果、人物关系、伏笔、引用和改编依据，输出本段详细分析与局部骨架。不要生成整部剧或压缩来源。"
            : stage.kind === "plan_assignment"
              ? `只分配本批 ${stage.episodes?.join("、")} 集。structured.episodeSources=[{episode,chapterIds}]必须逐集有真实章引用，最后一批必须补齐所有尚未覆盖的章。按需分页读取全部章节目录和已保存分配。`
              : stage.kind === "episodes"
                ? `只展开本批 ${stage.episodes?.join("、")} 集，保留剧情细节、人物弧、反转、来源与集末钩子。structured.episodes=[{episode,content}]。通过分页读取相关章节原文与详细分析，不重写其他集。`
                : stage.kind === "overview"
                  ? "只生成全局故事核、隐线、三幕、删减决策与付费卡点，按需核对分集，不重复分集正文；宿主无损拼接。"
                  : stage.kind === "plan_structure"
                    ? `根据规划材料安排 ${episodeCount} 集的故事核、人物弧、三幕与全局结构，分集分配在后续步骤保存。content不得超过 ${Math.min(PLANNING_OUTPUT_CHARACTERS, stage.pageSize ?? PLANNING_OUTPUT_CHARACTERS)} 个Unicode码点。`
                    : `对当前材料生成规划索引或合并索引，保留因果、人物弧、伏笔及原段key引用。这里只写规划材料，完整详细分析独立保留。content不得超过 ${Math.min(PLANNING_OUTPUT_CHARACTERS, stage.pageSize ?? PLANNING_OUTPUT_CHARACTERS)} 个Unicode码点。`;
        const prior =
          stage.kind === "source"
            ? progress.steps
                .filter((step) => step.kind === "source")
                .slice(-1)
                .map((step) => ({
                  key: step.key,
                  content: Array.from(step.content).slice(-SKELETON_READ_CHARACTERS).join(""),
                }))
            : referenceContent(stage);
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
              `【骨架分段协议】阶段 ${stage.key}，已保存 ${progress.steps.length}/${progress.total}。本次只提交这一段，不能按一般流程生成整份骨架。`,
              instruction,
              `按需读取每页最多 ${stage.pageSize ?? SKELETON_READ_CHARACTERS} 码点，使用nextOffset连续读取；source分析及原文完整保留。`,
              `项目配置：${JSON.stringify(material.project)}`,
              `章节目录（分页读取 chapters）：${JSON.stringify(material.chapters.slice(0, 20).map(({ id, index, title }) => ({ id, index, title: Array.from(title).slice(0, 100).join("") })))}`,
              `本步规划材料（完整详细分析用script_workspace的stepKey/offset/limit读取）：${JSON.stringify(prior)}`,
              stage.source ? `本段完整来源：${stage.source}` : "",
              stage.episodes
                ? `本批章引用：${JSON.stringify(plan?.episodeSources?.filter((source) => stage.episodes?.includes(source.episode)))}`
                : "",
              "调用一次 write_project_state({kind:'script_workspace',action:'upsert',data:{kind:'skeleton',content,structured?}})。工具成功即停止。本次 data 仅含当前段，宿主负责拼接和检查点保存。",
            ]
              .filter(Boolean)
              .join("\n"),
            writeGuard,
            stateOverride: {
              read: async (kind, query = {}) => {
                const offset = query.offset ?? 0;
                const limit = query.limit ?? stage.pageSize ?? SKELETON_READ_CHARACTERS;
                if (
                  !Number.isSafeInteger(offset) ||
                  Number(offset) < 0 ||
                  !Number.isSafeInteger(limit) ||
                  Number(limit) <= 0 ||
                  Number(limit) > (stage.pageSize ?? SKELETON_READ_CHARACTERS)
                )
                  return { error: "skeleton_read_range_invalid" };
                const page = (value: string) => {
                  const chars = Array.from(value);
                  const end = Math.min(chars.length, Number(offset) + Number(limit));
                  return {
                    content: chars.slice(Number(offset), end).join(""),
                    total: chars.length,
                    nextOffset: end < chars.length ? end : null,
                  };
                };
                if (kind === "script_workspace") {
                  if (
                    query.stepKey !== undefined &&
                    (typeof query.stepKey !== "string" || !done(query.stepKey))
                  )
                    return { error: "skeleton_read_range_invalid" };
                  const step = typeof query.stepKey === "string" ? done(query.stepKey) : undefined;
                  const content = page(
                    step
                      ? referenceText(step.key)
                      : JSON.stringify(
                          progress.steps.map(({ key, kind, episodeSources }) => ({
                            key,
                            kind,
                            episodeSources,
                          })),
                        ),
                  );
                  return {
                    kind: "skeleton",
                    generationStage: stage,
                    saved: progress.steps.length,
                    ...content,
                    steps: step
                      ? [{ key: step.key, kind: step.kind, content: content.content }]
                      : [],
                  };
                }
                if (kind === "chapters")
                  return page(
                    JSON.stringify(
                      material.chapters.map(({ id, index, title }) => ({ id, index, title })),
                    ),
                  );
                if (kind === "chapter_events") {
                  const chapter = material.chapters.find(
                    (chapter) => chapter.id === query.chapterId,
                  );
                  if (query.chapterId !== undefined && !chapter)
                    return { error: "skeleton_read_range_invalid" };
                  return page(
                    chapter
                      ? JSON.stringify(chapter)
                      : (stage.source ?? JSON.stringify(stageChapters.map(({ id }) => ({ id })))),
                  );
                }
                return { error: "skeleton_stage_read_out_of_scope" };
              },
              write: async (kind, data, action) => {
                if (!active || committed) return { error: "skeleton_stage_already_closed" };
                const guardError = writeGuard(kind, data, action);
                if (guardError) return { error: guardError };
                assertCurrent();
                if (typeof data.content !== "string" || !data.content.trim())
                  return { error: "generated_content_missing" };
                const step: Step = {
                  key: stage.key,
                  kind: stage.kind,
                  content: data.content,
                  auxiliary: stage.auxiliary,
                };
                if (
                  (stage.kind.endsWith("_notes") ||
                    stage.kind.endsWith("_merge") ||
                    stage.kind === "plan_structure") &&
                  Array.from(step.content).length >
                    Math.min(
                      PLANNING_OUTPUT_CHARACTERS,
                      stage.pageSize ?? PLANNING_OUTPUT_CHARACTERS,
                    )
                )
                  return { error: "skeleton_planning_output_too_large" };
                const structured = data.structured as Record<string, unknown> | undefined;
                if (stage.kind === "plan_assignment") {
                  const parsed = z.array(episodeSource).safeParse(structured?.episodeSources);
                  const ids = new Set(material.chapters.map((chapter) => chapter.id));
                  if (
                    !parsed.success ||
                    parsed.data.length !== stage.episodes?.length ||
                    parsed.data.some(
                      (source, index) =>
                        source.episode !== stage.episodes?.[index] ||
                        source.chapterIds.some((id) => !ids.has(id)),
                    )
                  )
                    return { error: "skeleton_episode_sources_invalid" };
                  if (stage.episodes?.at(-1) === episodeCount) {
                    const assigned = [
                      ...progress.steps
                        .filter((step) => step.kind === "plan_assignment")
                        .flatMap((step) => step.episodeSources ?? []),
                      ...parsed.data,
                    ];
                    if (
                      material.chapters.some(
                        (chapter) =>
                          !assigned.some((source) => source.chapterIds.includes(chapter.id)),
                      )
                    )
                      return { error: "skeleton_episode_sources_invalid" };
                  }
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
                const completed = stage.kind === "overview";
                generationStream.setLiveState(task.projectId, key, "saving");
                const result = saveProgress(
                  nextSteps,
                  `${stage.key}:attempt:${attemptCount}`,
                  completed,
                );
                committed = true;
                extendStages();
                return projectChangeResult(result.changes, {
                  ok: true,
                  version: result.version,
                  completed,
                  saved: nextSteps.length,
                  total: progress.total,
                });
              },
            },
          });
          signal.throwIfAborted();
          if (!committed) throw new Error("generated_content_missing");
          break;
        } catch (error) {
          active = false;
          if (committed) break;
          if (signal.aborted) throw error;
          const split =
            error instanceof LlmExecutionError &&
            error.code === "deterministic_input_error" &&
            error.retry.nextAction === "split_input";
          const reason = split
            ? "context_limit"
            : error instanceof LlmExecutionError
              ? "model_unavailable"
              : "generation_failed";
          progress.attempts = {
            ...progress.attempts,
            [stage.key]: { count: attemptCount, reason },
          };
          generationStream.setLiveStage(task.projectId, key, {
            kind: stage.kind,
            taskId: task.id,
            position: progress.steps.length + 1,
            saved: progress.steps.length,
            total: progress.total,
            episodes: stage.episodes,
            state: split ? "splitting" : "retrying",
            attempt: attemptCount,
            retryReason: reason,
          });
          if (split) {
            if ((stage.pageSize ?? SKELETON_READ_CHARACTERS) < 64) throw error;
            const children = splitStage(stage);
            if (children) {
              const parent: SkeletonGenerationStage = {
                ...stage,
                source: undefined,
                refs: undefined,
                children: children.map((child) => child.key),
                pageSize: Math.floor((stage.pageSize ?? SKELETON_READ_CHARACTERS) / 2),
              };
              if (
                stage.kind !== "source" &&
                stage.kind !== "episodes" &&
                stage.kind !== "plan_assignment"
              ) {
                parent.children = undefined;
                parent.refs = children.map((child) => ({
                  ...ref(child.key),
                  limit: parent.pageSize ?? SKELETON_READ_CHARACTERS,
                }));
              }
              for (const child of children) child.pageSize = parent.pageSize;
              stages.splice(index, 1, ...children, parent);
              progress.total =
                stages.length + (stages.some((stage) => stage.key === "overview") ? 0 : 1);
              saveProgress(progress.steps, `${stage.key}:split:${attemptCount}`);
              index--;
              break;
            }
            if (stage.source) throw error;
            const pageSize = Math.floor((stage.pageSize ?? SKELETON_READ_CHARACTERS) / 2);
            if (pageSize < 64) throw error;
            stage.pageSize = pageSize;
            stage.refs = stage.refs?.map((reference) => ({
              ...reference,
              limit: Math.max(1, Math.floor(reference.limit / 2)),
            }));
            saveProgress(progress.steps, `${stage.key}:shrink:${attemptCount}`);
            continue;
          }
          if (isSkeletonStopError(error)) throw error;
          saveProgress(progress.steps, `${stage.key}:retry:${attemptCount}`);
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
