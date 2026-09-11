import {
  type MarkArtLandDb,
  and,
  assets,
  chapterEvents,
  chapters,
  derivedAssets,
  episodeProductionWorkspaces,
  eq,
  mediaCandidates,
  novels,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
} from "@markartland/db";
import {
  type CreativePlan,
  PROMO_CLIP_PLAN_MAX_COUNT,
  PROMO_CLIP_PLAN_MIN_COUNT,
  nextAvailableEpisode,
  scenarioSourceKind,
  validateCreativePlan,
} from "@markartland/shared";
import type { CreateTaskResult, TaskCenter, TaskRow } from "@markartland/tasks";
import { asc } from "drizzle-orm";
import { z } from "zod";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";
import { saveCreativePlan } from "./dataObjects/creativePlanCommands";
import { defaultModelRefForKind } from "./defaultModels";
import { appendClipPlanRows, parseClipPlanRows } from "./promoClipPlan";
import { resolveProjectScenario } from "./scenarios";
import { SkillRouteError, resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "./taskCreationPolicy";

export const CreativeDocumentTarget = z.enum([
  "skeleton",
  "strategy",
  "clip_plan",
  "episode_script",
  "shooting_plan",
  "audio_visual_plan",
  "storyboard_table",
  "derived_assets",
]);
export type CreativeDocumentTarget = z.infer<typeof CreativeDocumentTarget>;

export interface EnqueueCreativeDocumentInput {
  target: CreativeDocumentTarget;
  episodeId?: string;
  metadata?: CreativeDocumentTaskMetadata;
}

export interface CreativeDocumentTaskMetadata {
  pipeline?: "game_promo_clip";
  batchId?: string;
  clipId?: string;
  scriptEpisodeId?: string;
  storyboardId?: string;
  trackId?: string;
  phase?: "phase1" | "phase2";
  phaseStage?: string;
  stage?: string;
}

export interface ClipPlanGenerationInput {
  count: number;
  hint?: string;
  batchId?: string;
}

/**
 * derive-assets 技能的「本集无需衍生」显式声明短语。SKILL.md 与后台任务指令都
 * 以它为硬契约：0 次写入 + 该声明 = 合法完成；0 次写入 + 无声明 = 任务失败
 *（generated_content_missing）。packages/skills 侧有 contract 测试钉住该短语。
 */
export const DERIVED_ASSETS_NONE_DECLARATION = "无需衍生资产";

export class CreativeDocumentTaskError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "CreativeDocumentTaskError";
  }
}

/**
 * D-02 production_v1 proposal boundary.
 *
 * The planning skill (C) may return a JSON candidate, but it does not own
 * persistence.  These functions are the single D boundary that parses the
 * candidate, checks project-owned source/media references, and commits the
 * complete candidate in one workspace transaction.  The legacy document
 * targets below deliberately keep their existing novel/document prerequisites.
 */
export interface ProductionPlanValidation {
  plan: CreativePlan;
  source: CreativePlan["brief"]["source"]["kind"];
  anchorIds: string[];
  sourceNovelId?: string;
  sourceChapterIds: string[];
  trustedProofAssetIds: string[];
}

function planFromProposal(input: unknown): unknown {
  if (input && typeof input === "object" && !Array.isArray(input) && "plan" in input) {
    return (input as { plan?: unknown }).plan;
  }
  return input;
}

/** Parse the model proposal without reading or changing project state. */
export function parseProductionPlanProposal(input: unknown): DomainResult<CreativePlan> {
  const parsed = validateCreativePlan(planFromProposal(input));
  if (!parsed.ok) {
    return domainFailure("invalid_input", "production plan proposal failed validation", {
      retryable: false,
      details: { productionCode: parsed.code, ...parsed.details },
    });
  }
  return domainSuccess(parsed.value);
}

function planAssetKind(
  db: MarkArtLandDb,
  projectId: string,
  assetId: string,
): "asset" | "derived_asset" | null {
  if (
    db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
      .get()
  ) {
    return "asset";
  }
  if (
    db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, assetId)))
      .get()
  ) {
    return "derived_asset";
  }
  return null;
}

function validatePlanReferences(
  db: MarkArtLandDb,
  projectId: string,
  plan: CreativePlan,
): DomainResult<ProductionPlanValidation> {
  const project = db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (!project) return domainFailure("not_found", "Project not found");
  if (plan.projectId !== projectId) {
    return domainFailure("invalid_input", "production plan projectId does not match the project", {
      retryable: false,
      details: { planProjectId: plan.projectId, projectId },
    });
  }

  const source = plan.brief.source;
  const sourceChapterIds = "chapterIds" in source ? [...source.chapterIds] : [];
  if (source.kind === "novel" || source.kind === "mixed") {
    const novel = db
      .select({ id: novels.id })
      .from(novels)
      .where(and(eq(novels.projectId, projectId), eq(novels.id, source.novelId)))
      .get();
    if (!novel) {
      return domainFailure("invalid_relation", "production plan source novel is unavailable", {
        retryable: false,
        details: { novelId: source.novelId },
      });
    }
    if (sourceChapterIds.length > 0) {
      const chaptersInNovel = new Set(
        db
          .select({ id: chapters.id })
          .from(chapters)
          .where(and(eq(chapters.projectId, projectId), eq(chapters.novelId, source.novelId)))
          .all()
          .map((chapter) => chapter.id),
      );
      const missingChapterIds = sourceChapterIds.filter((id) => !chaptersInNovel.has(id));
      if (missingChapterIds.length > 0) {
        return domainFailure(
          "invalid_relation",
          "production plan source chapters are unavailable",
          {
            retryable: false,
            details: { novelId: source.novelId, missingChapterIds },
          },
        );
      }
    }
  }

  for (const anchor of plan.anchors) {
    const kind = planAssetKind(db, projectId, anchor.assetId);
    if (!kind) {
      return domainFailure("invalid_relation", "production plan anchor asset is unavailable", {
        retryable: false,
        details: { anchorId: anchor.id, assetId: anchor.assetId },
      });
    }
    if (anchor.candidateId) {
      const candidate = db
        .select({
          id: mediaCandidates.id,
          state: mediaCandidates.state,
          filePath: mediaCandidates.filePath,
        })
        .from(mediaCandidates)
        .where(
          and(
            eq(mediaCandidates.projectId, projectId),
            eq(mediaCandidates.id, anchor.candidateId),
            eq(mediaCandidates.targetKind, kind),
            eq(mediaCandidates.targetId, anchor.assetId),
          ),
        )
        .get();
      if (!candidate || candidate.state !== "succeeded" || !candidate.filePath) {
        return domainFailure(
          "invalid_relation",
          "production plan anchor candidate is unavailable",
          {
            retryable: false,
            details: { anchorId: anchor.id, candidateId: anchor.candidateId },
          },
        );
      }
    }
  }

  const trustedProofAssetIds: string[] = [];
  if (plan.scenario === "game_promo") {
    for (const scene of plan.story.scenes) {
      if (scene.kind !== "real_gameplay_proof" || !scene.proofAssetId) continue;
      if (!planAssetKind(db, projectId, scene.proofAssetId)) {
        return domainFailure("invalid_relation", "real gameplay proof asset is unavailable", {
          retryable: false,
          details: { sceneId: scene.id, proofAssetId: scene.proofAssetId },
        });
      }
      trustedProofAssetIds.push(scene.proofAssetId);
    }
  }

  return domainSuccess({
    plan,
    source: source.kind,
    anchorIds: plan.anchors.map((anchor) => anchor.id),
    ...(source.kind === "novel" || source.kind === "mixed"
      ? { sourceNovelId: source.novelId }
      : {}),
    sourceChapterIds,
    trustedProofAssetIds,
  });
}

/**
 * Validate a production_v1 candidate against the current project's owned
 * references.  This remains a read-only operation; no legacy document is
 * created as a side effect of validation.
 */
export function validateProductionPlanProposal(
  db: MarkArtLandDb,
  projectId: string,
  input: unknown,
): DomainResult<ProductionPlanValidation> {
  if (!projectId.trim()) return domainFailure("invalid_input", "projectId is required");
  const parsed = parseProductionPlanProposal(input);
  if (!parsed.ok) return parsed;
  return validatePlanReferences(db, projectId, parsed.value);
}

export interface CommitProductionPlanProposalInput {
  proposal: unknown;
  requestId: string;
  batchId?: string;
  snapshotRefs?: string[];
}

/** Commit one validated proposal as a complete plan candidate, atomically. */
export function commitProductionPlanProposal(
  db: MarkArtLandDb,
  context: OperationContext,
  input: CommitProductionPlanProposalInput,
): DomainResult<{ plan: CreativePlan; workspaceId: string; revision: number }> {
  if (!input || typeof input.requestId !== "string" || !input.requestId.trim()) {
    return domainFailure("invalid_input", "requestId is required");
  }
  const validated = validateProductionPlanProposal(db, context.projectId ?? "", input.proposal);
  if (!validated.ok) return validated;
  return saveCreativePlan(db, context, {
    plan: validated.value.plan,
    requestId: input.requestId,
    batchId: input.batchId,
    snapshotRefs: input.snapshotRefs,
  });
}

/** Batch alias used by C's bounded model-output runner.  All validation occurs
 * before the workspace write, so malformed output cannot publish a partial
 * plan or a Markdown-only success. */
export function commitProductionPlanBatch(
  db: MarkArtLandDb,
  context: OperationContext,
  input: CommitProductionPlanProposalInput & { batchId: string },
): DomainResult<{ plan: CreativePlan; workspaceId: string; revision: number }> {
  if (!input || typeof input.batchId !== "string" || !input.batchId.trim()) {
    return domainFailure("invalid_input", "batchId is required");
  }
  return commitProductionPlanProposal(db, context, input);
}

/**
 * Locale-neutral description handle resolved by the client dictionary
 * (`taskDesc_${key}`); the plain `description` stays the English baseline.
 */
interface TaskDescriptionSpec {
  key: string;
  params?: Record<string, string | number>;
}

interface ResolvedCreativeDocumentTarget {
  target: CreativeDocumentTarget;
  episodeId?: string;
  episodeNumber?: number;
  relatedObject: { kind: string; id: string };
  skill: string;
  task: string;
  description: string;
  desc?: TaskDescriptionSpec;
}

/** Old rows predate payload.desc: rebuild it from the target when params survive. */
function legacyDescForTarget(
  target: CreativeDocumentTarget,
  episodeNumber: number | undefined,
  payload: Record<string, unknown>,
): TaskDescriptionSpec | undefined {
  switch (target) {
    case "clip_plan":
      return typeof payload.count === "number"
        ? { key: "clip_plan_append", params: { count: payload.count } }
        : undefined;
    case "shooting_plan":
    case "audio_visual_plan":
    case "storyboard_table":
    case "derived_assets":
    case "episode_script": {
      const key =
        target === "shooting_plan"
          ? "director_plan"
          : target === "audio_visual_plan"
            ? "audio_visual_plan"
            : target === "storyboard_table"
              ? "storyboard"
              : target;
      return typeof episodeNumber === "number"
        ? { key, params: { episode: episodeNumber } }
        : undefined;
    }
    default:
      return { key: target };
  }
}

export function enqueueCreativeDocumentGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  input: EnqueueCreativeDocumentInput,
): CreateTaskResult {
  const resolved = resolveCreativeDocumentTarget(db, projectId, input);
  assertCreativeDocumentPrerequisites(db, projectId, resolved);
  if (!isCreativeDocumentEmpty(db, projectId, resolved)) {
    throw new CreativeDocumentTaskError("content_exists", 409);
  }
  const activeEpisodeTask =
    resolved.target === "episode_script"
      ? taskCenter
          .list(projectId, ["pending", "running"])
          .find(
            (task) =>
              task.type === "creative_document_generation" &&
              task.payload?.target === "episode_script" &&
              (resolved.episodeId
                ? task.payload?.episodeId === resolved.episodeId ||
                  (!task.payload?.episodeId &&
                    task.payload?.episodeNumber === resolved.episodeNumber)
                : task.payload?.episodeNumber === resolved.episodeNumber),
          )
      : undefined;
  if (activeEpisodeTask) return { task: activeEpisodeTask, reused: true };
  assertTaskEntrypoint("creative_document_generation", "page_route");
  const workflowBinding = resolveProjectTaskBinding(db, projectId, {
    type: "creative_document_generation",
    relatedObjectKind: resolved.relatedObject.kind,
    providerKind: "text",
  });
  return taskCenter.createOrReuseActive({
    projectId,
    type: "creative_document_generation",
    relatedObject: resolved.relatedObject,
    model: defaultModelRefForKind(db, projectId, "text"),
    description: resolved.description,
    payload: {
      ...(resolved.desc ? { desc: resolved.desc } : {}),
      target: resolved.target,
      skill: resolved.skill,
      task: resolved.task,
      ...workflowBinding,
      ...(resolved.episodeId ? { episodeId: resolved.episodeId } : {}),
      ...(resolved.episodeNumber ? { episodeNumber: resolved.episodeNumber } : {}),
      ...(input.metadata ?? {}),
    },
    maxRetries: 0,
  });
}

export function enqueueClipPlanGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  input: ClipPlanGenerationInput,
): CreateTaskResult {
  if (
    !Number.isInteger(input.count) ||
    input.count < PROMO_CLIP_PLAN_MIN_COUNT ||
    input.count > PROMO_CLIP_PLAN_MAX_COUNT
  ) {
    throw new CreativeDocumentTaskError("invalid_input", 400);
  }
  if (!workspaceContent(db, projectId, "skeleton")) {
    throw new CreativeDocumentTaskError("world_bible_required", 409);
  }

  const workspace = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, "clip_plan")))
    .get();
  const existingRows = parseClipPlanRows(workspace?.structured);
  const activeTask = taskCenter
    .list(projectId, ["pending", "running"])
    .find(
      (task) =>
        task.type === "creative_document_generation" && task.payload?.target === "clip_plan",
    );
  if (activeTask) return { task: activeTask, reused: true };

  assertTaskEntrypoint("creative_document_generation", "page_route");
  const workflowBinding = resolveProjectTaskBinding(db, projectId, {
    type: "creative_document_generation",
    relatedObjectKind: "clip_plan",
    providerKind: "text",
  });
  return taskCenter.createOrReuseActive({
    projectId,
    type: "creative_document_generation",
    relatedObject: { kind: "clip_plan", id: `${projectId}:clip_plan` },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Append ${input.count} clip plan entries`,
    payload: {
      desc: { key: "clip_plan_append", params: { count: input.count } },
      target: "clip_plan",
      skill: "promo-clip-plan",
      task: [
        `追加生成 ${input.count} 条片段配方，不得删除或覆盖已有配方。`,
        `已有配方标题：${existingRows.map((row) => row.title).join("、") || "无"}。`,
        input.hint ? `用户补充要求：${input.hint}` : "",
        "将结果作为 ClipBrief JSON rows 写入 clip_plan 工作区；重复标题先重试一次，仍重复则加序号改名。",
        "最多读取项目状态三次；读取后立即调用一次 write_project_state 写入 rows，不要继续循环读取或只输出说明。",
      ]
        .filter(Boolean)
        .join("\n"),
      count: input.count,
      hint: input.hint ?? "",
      existingRowIds: existingRows.map((row) => row.id),
      existingRowCount: existingRows.length,
      ...(input.batchId ? { batchId: input.batchId } : {}),
      ...workflowBinding,
    },
    maxRetries: 0,
  });
}

export async function runCreativeDocumentGeneration(
  db: MarkArtLandDb,
  task: TaskRow,
  signal: AbortSignal,
  runSkill: (input: {
    projectId: string;
    taskId: string;
    skill: string;
    task: string;
    signal: AbortSignal;
    episodeId?: string;
    workflowTarget?: { kind: string; id?: string };
    writeGuard: (kind: string, data: Record<string, unknown>, action?: string) => string | null;
  }) => Promise<unknown>,
): Promise<void> {
  const resolved = resolvedTargetFromTask(task);
  assertCreativeDocumentPrerequisites(db, task.projectId, resolved);
  if (resolved.target === "clip_plan") {
    const existingRowCount =
      typeof task.payload?.existingRowCount === "number" ? task.payload.existingRowCount : 0;
    await runSkill({
      projectId: task.projectId,
      taskId: task.id,
      skill: resolved.skill,
      task: resolved.task,
      signal,
      writeGuard: (kind, data, action) =>
        creativeDocumentWriteGuard(db, task.projectId, resolved, kind, data, action),
    });
    const workspace = db
      .select()
      .from(scriptWorkspaces)
      .where(
        and(eq(scriptWorkspaces.projectId, task.projectId), eq(scriptWorkspaces.kind, "clip_plan")),
      )
      .get();
    if (parseClipPlanRows(workspace?.structured).length <= existingRowCount) {
      throw new CreativeDocumentTaskError("generated_content_missing", 500);
    }
    return;
  }
  if (!isCreativeDocumentEmpty(db, task.projectId, resolved)) return;

  const skillOutcome = await runSkill({
    projectId: task.projectId,
    taskId: task.id,
    skill: resolved.skill,
    task: resolved.task,
    signal,
    episodeId: resolved.episodeId,
    workflowTarget: workflowTargetForBackgroundSkill(resolved),
    writeGuard: (kind, data, action) =>
      creativeDocumentWriteGuard(db, task.projectId, resolved, kind, data, action),
  });

  if (!isCreativeDocumentComplete(db, task.projectId, resolved, skillOutcome)) {
    throw new CreativeDocumentTaskError("generated_content_missing", 500);
  }
}

export function creativeDocumentTargetFromTask(task: TaskRow): CreativeDocumentTarget | undefined {
  const parsed = CreativeDocumentTarget.safeParse(task.payload?.target);
  return parsed.success ? parsed.data : undefined;
}

/**
 * 工作流技能改经技能路由矩阵（slot: workflow_skill）解析——六个创作文档目标的
 * 原硬编码技能名已固化为内置路由行；场景级覆盖 = 加一行带 projectType 的配置。
 * 未命中/歧义/技能失效按原语义拒绝入队（409，fail-closed）。
 */
function workflowSkillFor(
  db: MarkArtLandDb,
  projectId: string,
  target: CreativeDocumentTarget,
): string {
  const projectType =
    db
      .select({ projectType: projects.projectType })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.projectType ?? null;
  try {
    const resolved = resolveSkillRoute(
      db,
      { slot: "workflow_skill", context: { targetKind: target, projectType } },
      skillSource(),
    );
    if (resolved) return resolved.skillName;
  } catch (error) {
    if (error instanceof SkillRouteError) {
      throw new CreativeDocumentTaskError(error.code, 409);
    }
    throw error;
  }
  throw new CreativeDocumentTaskError("skill_route_miss", 409);
}

function resolveCreativeDocumentTarget(
  db: MarkArtLandDb,
  projectId: string,
  input: EnqueueCreativeDocumentInput,
): ResolvedCreativeDocumentTarget {
  if (input.target === "skeleton") {
    return {
      target: input.target,
      relatedObject: { kind: "script_workspace", id: `${projectId}:skeleton` },
      skill: workflowSkillFor(db, projectId, "skeleton"),
      task: "生成当前项目的故事骨架。目标工作区为空，只执行首次生成并保存。",
      description: "Generate story skeleton",
      desc: { key: "skeleton" },
    };
  }
  if (input.target === "strategy") {
    return {
      target: input.target,
      relatedObject: { kind: "script_workspace", id: `${projectId}:strategy` },
      skill: workflowSkillFor(db, projectId, "strategy"),
      task: "生成当前项目的改编策略。目标工作区为空，只执行首次生成并保存。",
      description: "Generate adaptation strategy",
      desc: { key: "strategy" },
    };
  }
  if (input.target === "clip_plan") {
    return {
      target: input.target,
      relatedObject: { kind: "clip_plan", id: `${projectId}:clip_plan` },
      skill: "promo-clip-plan",
      task: "追加生成片段配方，只能向 clip_plan 工作区追加 ClipBrief rows，不得覆盖已有行。最多读取项目状态三次，随后立即写入 rows。",
      description: "Append clip plan entries",
      desc: { key: "clip_plan_append" },
    };
  }
  if (input.target === "episode_script") {
    const episodes = db
      .select()
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.projectId, projectId))
      .orderBy(asc(scriptEpisodes.episode), asc(scriptEpisodes.createdAt))
      .all();
    const requested = input.episodeId
      ? episodes.find((episode) => episode.id === input.episodeId)
      : undefined;
    if (input.episodeId && !requested) {
      throw new CreativeDocumentTaskError("episode_not_found", 404);
    }
    const empty = requested ?? episodes.find((episode) => episode.content.trim().length === 0);
    const episodeNumber =
      empty?.episode ?? nextAvailableEpisode(episodes.map((episode) => episode.episode));
    return {
      target: input.target,
      episodeId: empty?.id,
      episodeNumber,
      relatedObject: {
        kind: "script_episode",
        id: empty?.id ?? `${projectId}:ep#${episodeNumber}`,
      },
      skill: workflowSkillFor(db, projectId, "episode_script"),
      task: `生成并保存 EP${episodeNumber} 分集剧本。只生成这一集，不修改已有剧本。`,
      description: `Generate EP${episodeNumber} episode script`,
      desc: { key: "episode_script", params: { episode: episodeNumber } },
    };
  }

  const episode = input.episodeId
    ? db
        .select()
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.episodeId)))
        .get()
    : undefined;
  if (!episode) throw new CreativeDocumentTaskError("episode_not_found", 404);

  if (input.target === "shooting_plan") {
    return {
      target: input.target,
      episodeId: episode.id,
      episodeNumber: episode.episode,
      relatedObject: { kind: "episode_workspace", id: `${episode.id}:shooting_plan` },
      skill: workflowSkillFor(db, projectId, "shooting_plan"),
      task: `为 EP${episode.episode} 生成并保存导演计划。只处理 scriptEpisodeId=${episode.id}。`,
      description: `Generate EP${episode.episode} director plan`,
      desc: { key: "director_plan", params: { episode: episode.episode } },
    };
  }
  if (input.target === "audio_visual_plan") {
    return {
      target: input.target,
      episodeId: episode.id,
      episodeNumber: episode.episode,
      relatedObject: { kind: "episode_workspace", id: `${episode.id}:audio_visual_plan` },
      skill: workflowSkillFor(db, projectId, "audio_visual_plan"),
      task: `为 EP${episode.episode} 生成并保存视听创作方案。只处理 scriptEpisodeId=${episode.id}。`,
      description: `Generate EP${episode.episode} audio-visual creative plan`,
      desc: { key: "audio_visual_plan", params: { episode: episode.episode } },
    };
  }
  if (input.target === "derived_assets") {
    return {
      target: input.target,
      episodeId: episode.id,
      episodeNumber: episode.episode,
      relatedObject: { kind: "episode_derived_assets", id: episode.id },
      skill: workflowSkillFor(db, projectId, "derived_assets"),
      // 文案刻意不出现「导演」「拍摄计划」「分镜表」等词——FlowGuard 按 turn 文本
      // 正则匹配规则，误触会在后台任务中途注入无关技能指令（契约测试钉住）。
      task: [
        `为 EP${episode.episode} 执行衍生资产分析：以⑦衍生资产预划清单为硬约束逐条落地。`,
        `只处理 scriptEpisodeId=${episode.id}；每次 write_project_state（kind="derived_assets"）的 data 必须同时携带 scriptEpisodeId="${episode.id}" 与 baseAssetId。`,
        `若预划清单为空或明确声明无需衍生，不要写入任何内容，直接返回"${DERIVED_ASSETS_NONE_DECLARATION}"。`,
      ].join(""),
      description: `Analyze EP${episode.episode} derived assets`,
      desc: { key: "derived_assets", params: { episode: episode.episode } },
    };
  }
  return {
    target: "storyboard_table",
    episodeId: episode.id,
    episodeNumber: episode.episode,
    relatedObject: { kind: "storyboard_table", id: episode.id },
    skill: workflowSkillFor(db, projectId, "storyboard_table"),
    task: `为 EP${episode.episode} 生成并保存完整分镜表。只处理 scriptEpisodeId=${episode.id}。`,
    description: `Generate EP${episode.episode} storyboard`,
    desc: { key: "storyboard", params: { episode: episode.episode } },
  };
}

function resolvedTargetFromTask(task: TaskRow): ResolvedCreativeDocumentTarget {
  const target = CreativeDocumentTarget.safeParse(task.payload?.target);
  // Retry/resume paths rebuild the resolved target from the persisted row; the
  // stored desc handle rides in the payload exactly as it was created.
  const desc = (() => {
    const raw = task.payload?.desc;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const spec = raw as { key?: unknown; params?: unknown };
      if (typeof spec.key === "string") {
        return {
          key: spec.key,
          ...(spec.params && typeof spec.params === "object"
            ? { params: spec.params as Record<string, string | number> }
            : {}),
        };
      }
    }
    return undefined;
  })();
  const skill = typeof task.payload?.skill === "string" ? task.payload.skill : "";
  const taskText = typeof task.payload?.task === "string" ? task.payload.task : "";
  const episodeId =
    typeof task.payload?.episodeId === "string" ? task.payload.episodeId : undefined;
  const episodeNumber =
    typeof task.payload?.episodeNumber === "number" ? task.payload.episodeNumber : undefined;
  if (!target.success || !skill || !taskText || !task.relatedObject) {
    throw new CreativeDocumentTaskError("invalid_creative_document_task", 400);
  }
  return {
    target: target.data,
    episodeId,
    episodeNumber,
    relatedObject: task.relatedObject,
    skill,
    task: taskText,
    description: task.description,
    desc:
      desc ??
      legacyDescForTarget(
        target.data,
        episodeNumber,
        task.payload && typeof task.payload === "object" ? task.payload : {},
      ),
  };
}

/**
 * The seed the project-level planning documents are generated from.
 *
 * A novel-sourced scenario (comic_drama) must have chapter events before the
 * skeleton can be written — that is the material being adapted. A brief-sourced
 * scenario has no novel at all, so demanding chapter events would make its
 * first document permanently un-generatable; its seed is the project brief
 * (`projects.intro`), which the per-turn project context already carries into
 * the model.
 */
function assertSourceMaterial(db: MarkArtLandDb, projectId: string): void {
  const project = db
    .select({ projectType: projects.projectType, intro: projects.intro })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const scenario = resolveProjectScenario(db, project?.projectType ?? null);
  if (scenarioSourceKind(scenario) === "brief") {
    if (!project?.intro.trim()) {
      throw new CreativeDocumentTaskError("project_brief_required", 409);
    }
    return;
  }
  if (
    !db
      .select({ id: chapterEvents.id })
      .from(chapterEvents)
      .where(eq(chapterEvents.projectId, projectId))
      .get()
  ) {
    throw new CreativeDocumentTaskError("chapter_events_required", 409);
  }
}

function assertCreativeDocumentPrerequisites(
  db: MarkArtLandDb,
  projectId: string,
  target: ResolvedCreativeDocumentTarget,
): void {
  if (target.target === "skeleton") {
    assertSourceMaterial(db, projectId);
    return;
  }
  if (target.target === "strategy") {
    if (!workspaceContent(db, projectId, "skeleton")) {
      throw new CreativeDocumentTaskError("story_skeleton_required", 409);
    }
    assertSourceMaterial(db, projectId);
    return;
  }
  if (target.target === "clip_plan") {
    if (!workspaceContent(db, projectId, "skeleton")) {
      throw new CreativeDocumentTaskError("world_bible_required", 409);
    }
    return;
  }
  if (target.target === "episode_script") {
    if (!workspaceContent(db, projectId, "skeleton")) {
      throw new CreativeDocumentTaskError("story_skeleton_required", 409);
    }
    if (!workspaceContent(db, projectId, "strategy")) {
      throw new CreativeDocumentTaskError("adaptation_strategy_required", 409);
    }
    return;
  }
  const episode = target.episodeId
    ? db
        .select()
        .from(scriptEpisodes)
        .where(
          and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, target.episodeId)),
        )
        .get()
    : undefined;
  if (!episode) throw new CreativeDocumentTaskError("episode_not_found", 404);
  if (!episode.content.trim()) {
    throw new CreativeDocumentTaskError("episode_script_required", 409);
  }
  if (target.target === "storyboard_table") {
    if (!episodeWorkspaceContent(db, projectId, episode.id, "shooting_plan")) {
      throw new CreativeDocumentTaskError("shooting_plan_required", 409);
    }
    if (
      !db
        .select({ id: scriptEpisodeAssets.id })
        .from(scriptEpisodeAssets)
        .where(
          and(
            eq(scriptEpisodeAssets.projectId, projectId),
            eq(scriptEpisodeAssets.scriptEpisodeId, episode.id),
          ),
        )
        .get()
    ) {
      throw new CreativeDocumentTaskError("episode_assets_required", 409);
    }
  }
  if (target.target === "derived_assets") {
    // 技能以导演计划⑦预划清单为硬约束，且写入需要按 baseAssetId 挂到本集
    // 已链接的基础资产上——两者缺一都会产出幽灵任务，入队时直接 409。
    if (
      !episodeWorkspaceContent(db, projectId, episode.id, "shooting_plan") &&
      !episodeWorkspaceContent(db, projectId, episode.id, "audio_visual_plan")
    ) {
      throw new CreativeDocumentTaskError("shooting_plan_required", 409);
    }
    if (
      !db
        .select({ id: scriptEpisodeAssets.id })
        .from(scriptEpisodeAssets)
        .where(
          and(
            eq(scriptEpisodeAssets.projectId, projectId),
            eq(scriptEpisodeAssets.scriptEpisodeId, episode.id),
            eq(scriptEpisodeAssets.assetKind, "asset"),
          ),
        )
        .get()
    ) {
      throw new CreativeDocumentTaskError("episode_assets_required", 409);
    }
  }
}

function isCreativeDocumentEmpty(
  db: MarkArtLandDb,
  projectId: string,
  target: ResolvedCreativeDocumentTarget,
): boolean {
  switch (target.target) {
    case "skeleton":
    case "strategy":
      return !workspaceContent(db, projectId, target.target);
    case "clip_plan":
      return false;
    case "episode_script":
      return !episodeContent(db, projectId, target.episodeId, target.episodeNumber);
    case "shooting_plan":
      return !episodeWorkspaceContent(db, projectId, target.episodeId, "shooting_plan");
    case "audio_visual_plan":
      return !episodeWorkspaceContent(db, projectId, target.episodeId, "audio_visual_plan");
    case "storyboard_table":
      return storyboardCount(db, projectId, target.episodeId) === 0;
    case "derived_assets":
      return episodeDerivedAssetLinkCount(db, projectId, target.episodeId) === 0;
  }
}

function isCreativeDocumentComplete(
  db: MarkArtLandDb,
  projectId: string,
  target: ResolvedCreativeDocumentTarget,
  skillOutcome?: unknown,
): boolean {
  if (target.target === "derived_assets") {
    // 三分支完成契约：写入 ≥1 条并挂到本集 → 完成；0 写入但技能按 SKILL.md
    // 契约显式返回"无需衍生资产" → 合法完成；0 写入且无声明 → 未完成（由调用
    // 方抛 generated_content_missing，防止模型只分析不写入还谎称完成）。
    if (episodeDerivedAssetLinkCount(db, projectId, target.episodeId) > 0) return true;
    return (
      typeof skillOutcome === "string" && skillOutcome.includes(DERIVED_ASSETS_NONE_DECLARATION)
    );
  }
  if (target.target !== "storyboard_table") {
    return !isCreativeDocumentEmpty(db, projectId, target);
  }
  return (
    storyboardCount(db, projectId, target.episodeId) > 0 &&
    Boolean(episodeWorkspaceContent(db, projectId, target.episodeId, "storyboard_table"))
  );
}

function creativeDocumentWriteGuard(
  db: MarkArtLandDb,
  projectId: string,
  target: ResolvedCreativeDocumentTarget,
  kind: string,
  data: Record<string, unknown>,
  action?: string,
): string | null {
  const dataEpisodeId = typeof data.scriptEpisodeId === "string" ? data.scriptEpisodeId : undefined;
  if (target.target === "derived_assets") {
    // 只放行挂到目标集的衍生资产写入；delete 不属于首次生成语义，一律拒绝。
    // data 缺 scriptEpisodeId 也拒绝——写路径靠它建立本集链接（scriptEpisodeAssets），
    // 漏掉会产出游离行，完成校验也数不到。
    if (kind === "derived_assets" && action !== "delete" && dataEpisodeId === target.episodeId) {
      return null;
    }
    return "background_generation_write_out_of_scope";
  }
  if (target.target === "clip_plan" && kind === "script_workspace" && data.kind === "clip_plan") {
    return parseClipPlanRows(data.structured).length > 0 ? null : "clip_plan_rows_required";
  }
  if (target.target === "skeleton" && kind === "script_workspace" && data.kind === "skeleton") {
    return workspaceContent(db, projectId, "skeleton") ? "content_exists" : null;
  }
  if (target.target === "strategy" && kind === "script_workspace" && data.kind === "strategy") {
    return workspaceContent(db, projectId, "strategy") ? "content_exists" : null;
  }
  if (target.target === "episode_script" && kind === "script_episode") {
    const dataEpisode = Number(data.episode);
    if (dataEpisode !== target.episodeNumber) return "background_generation_write_out_of_scope";
    return episodeContent(db, projectId, target.episodeId, target.episodeNumber)
      ? "content_exists"
      : null;
  }
  if (
    target.target === "shooting_plan" &&
    kind === "episode_production_workspace" &&
    dataEpisodeId === target.episodeId &&
    data.kind === "shooting_plan"
  ) {
    return episodeWorkspaceContent(db, projectId, target.episodeId, "shooting_plan")
      ? "content_exists"
      : null;
  }
  if (
    target.target === "audio_visual_plan" &&
    kind === "episode_production_workspace" &&
    dataEpisodeId === target.episodeId &&
    data.kind === "audio_visual_plan"
  ) {
    return episodeWorkspaceContent(db, projectId, target.episodeId, "audio_visual_plan")
      ? "content_exists"
      : null;
  }
  if (
    target.target === "storyboard_table" &&
    kind === "storyboards" &&
    dataEpisodeId === target.episodeId
  ) {
    return storyboardCount(db, projectId, target.episodeId) > 0 ? "content_exists" : null;
  }
  if (
    target.target === "storyboard_table" &&
    kind === "episode_production_workspace" &&
    dataEpisodeId === target.episodeId &&
    data.kind === "storyboard_table"
  ) {
    return episodeWorkspaceContent(db, projectId, target.episodeId, "storyboard_table")
      ? "content_exists"
      : null;
  }
  return "background_generation_write_out_of_scope";
}

function workspaceContent(db: MarkArtLandDb, projectId: string, kind: string): string {
  return (
    db
      .select({ content: scriptWorkspaces.content })
      .from(scriptWorkspaces)
      .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind)))
      .get()
      ?.content.trim() ?? ""
  );
}

function episodeContent(
  db: MarkArtLandDb,
  projectId: string,
  episodeId?: string,
  episodeNumber?: number,
): string {
  const row = episodeId
    ? db
        .select({ content: scriptEpisodes.content })
        .from(scriptEpisodes)
        .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
        .get()
    : episodeNumber
      ? db
          .select({ content: scriptEpisodes.content })
          .from(scriptEpisodes)
          .where(
            and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episodeNumber)),
          )
          .get()
      : undefined;
  return row?.content.trim() ?? "";
}

function episodeWorkspaceContent(
  db: MarkArtLandDb,
  projectId: string,
  episodeId: string | undefined,
  kind: string,
): string {
  if (!episodeId) return "";
  return (
    db
      .select({ content: episodeProductionWorkspaces.content })
      .from(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          eq(episodeProductionWorkspaces.scriptEpisodeId, episodeId),
          eq(episodeProductionWorkspaces.kind, kind),
        ),
      )
      .get()
      ?.content.trim() ?? ""
  );
}

/** 本集已链接的衍生资产条数（写路径在带 scriptEpisodeId 写入时自动建链）。 */
function episodeDerivedAssetLinkCount(
  db: MarkArtLandDb,
  projectId: string,
  episodeId: string | undefined,
): number {
  if (!episodeId) return 0;
  return db
    .select({ id: scriptEpisodeAssets.id })
    .from(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        eq(scriptEpisodeAssets.scriptEpisodeId, episodeId),
        eq(scriptEpisodeAssets.assetKind, "derived_asset"),
      ),
    )
    .all().length;
}

function storyboardCount(
  db: MarkArtLandDb,
  projectId: string,
  episodeId: string | undefined,
): number {
  if (!episodeId) return 0;
  return db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .all().length;
}

/**
 * Background creative tasks already know the object they are producing. Pass
 * that object to workflow routing explicitly; otherwise an episode id alone
 * is interpreted as the script-episode target, which routes production skills
 * back to the clip-script stage in scenario-aware workflows.
 */
function workflowTargetForBackgroundSkill(
  target: ResolvedCreativeDocumentTarget,
): { kind: string; id?: string } | undefined {
  if (!target.episodeId) return undefined;
  switch (target.target) {
    case "episode_script":
      return { kind: "script_episode", id: target.episodeId };
    case "shooting_plan":
      return { kind: "production_workspace", id: target.episodeId };
    case "storyboard_table":
      return { kind: "storyboard", id: target.episodeId };
    case "derived_assets":
      return { kind: "asset", id: target.episodeId };
    default:
      return undefined;
  }
}
