/**
 * 创作文档类后台任务的入队与执行：骨架、改编策略、片段配方、分集剧本、导演计划、
 * 视听方案、分镜表、衍生资产八类目标共用 `creative_document_generation` 一个 TaskType。
 *
 * 数据通道：页面路由 / agent → 本模块的 `enqueue*` → `TaskCenter.createOrReuseActive` →
 * workers 的 `runCreativeDocumentGeneration` → `runBackgroundAgentSkill`（写入受
 * `creativeDocumentWriteGuard` 约束）。
 * 边界：模型调用、提示词与技能实现不在本模块；这里只管目标解析、前置校验、判重入队与完成校验。
 * 不变量：
 *   1. 每次新建任务前先过 `assertTaskEntrypoint`，判重交给 `createOrReuseActive`（键 = type + model
 *      + relatedObject + payload 的稳定序列化，只在同项目 pending/running 里找）；
 *   2. 完整文档拒绝覆盖生成；骨架分段草稿可从检查点继续，其余目标只允许首次生成；
 *   3. 写守卫只放行属于该目标的（`kind` + `data.kind` + `scriptEpisodeId`）写入，其余一律
 *      `background_generation_write_out_of_scope`。
 * 被 `apps/web/src/lib/server/promoLiteralBoundaries.test.ts` 按源码文本扫描：不得出现
 * 「引号包中文 + 等号比较」的形态；被 `taskCreationPolicy.test.ts` 扫描：必须保留
 * `createOrReuseActive`、`assertTaskEntrypoint`、`resolveProjectTaskBinding`、`workflowBinding`。
 * 提交边界：编排技能只产出候选 JSON，持久化一律经本文的提交函数；校验失败不得留下半份计划。
 * 被 `diagnosticCodeRegistry.test.ts` 按源码文本扫描：`CreativeDocumentTaskError("…")` 的字面量
 * 会随 409 / 404 响应进界面，必须登记三语白话；新增码前先看那个测试的红名单。
 */
import {
  type MuvkaDb,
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
} from "@muvka/db";
import {
  type CreativePlan,
  PROMO_CLIP_PLAN_MAX_COUNT,
  PROMO_CLIP_PLAN_MIN_COUNT,
  nextAvailableEpisode,
  scenarioSourceKind,
  validateCreativePlan,
} from "@muvka/shared";
import {
  type CreateTaskResult,
  type TaskCenter,
  type TaskRow,
  recordTaskOutputDiagnostic,
} from "@muvka/tasks";
import { asc } from "drizzle-orm";
import { z } from "zod";
import { DERIVED_ASSETS_NONE_DECLARATION } from "../derivedAssetPlan";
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
import {
  type BackgroundDocumentSkillInput,
  type SkeletonStageRetryOptions,
  isSkeletonComplete,
  runSkeletonGeneration,
} from "./skeletonGeneration";
import { SkillRouteError, resolveSkillRoute } from "./skillRouting";
import { skillSource } from "./skills";
import { collectStoryboardPlanFindings } from "./storyboardPlanFindings";
import { storyboardRepairSource } from "./storyboardRepairContract";
import { assertTaskEntrypoint, resolveProjectTaskBinding } from "./taskCreationPolicy";

/**
 * 八类创作文档目标。每个目标对应一段技能路由（slot `workflow_skill`）、一种前置材料组合
 * 和一套写入白名单；目标值写进任务 payload 的 `target` 字段，worker 据此重建上下文。
 */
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

/** 创作文档入队输入。 */
export interface EnqueueCreativeDocumentInput {
  target: CreativeDocumentTarget;
  mode?: "repair";
  /** 分集相关目标的目标集；`episode_script` 缺省时自动挑集，其余分集目标缺省则报 404。 */
  episodeId?: string;
  /** 原样并入任务 payload 的上游标签，本模块不解释其含义。 */
  metadata?: CreativeDocumentTaskMetadata;
}

/** 上游编排写进任务 payload 的标签字段；worker 与编排回读它们，本模块只透传。 */
export interface CreativeDocumentTaskMetadata {
  /** 固定管线标记；目前只用于片段配方批处理。 */
  pipeline?: "game_promo_clip";
  /** 一次批处理的 id，同一批的任务共享。 */
  batchId?: string;
  /** 批次内单个片段的 id。 */
  clipId?: string;
  /** 目标分集剧本 id。 */
  scriptEpisodeId?: string;
  /** 目标分镜行 id。 */
  storyboardId?: string;
  /** 目标视频轨 id。 */
  trackId?: string;
  /** 两阶段编排的阶段号。 */
  phase?: "phase1" | "phase2";
  /** 阶段内的子步骤名。 */
  phaseStage?: string;
  /** 编排步骤名。 */
  stage?: string;
}

/** 片段配方追加入队输入。 */
export interface ClipPlanGenerationInput {
  /** 本次追加的配方条数，必须是 `[PROMO_CLIP_PLAN_MIN_COUNT, PROMO_CLIP_PLAN_MAX_COUNT]` 内的整数。 */
  count: number;
  /** 用户补充要求，拼进给技能的指令文本。 */
  hint?: string;
  /** 批次 id，透传给编排。 */
  batchId?: string;
}

/**
 * derive-assets 技能的「本集无需衍生」显式声明短语。SKILL.md 与后台任务指令都
 * 以它为硬契约：0 次写入 + 该声明 = 合法完成；0 次写入 + 无声明 = 任务失败
 *（generated_content_missing）。packages/skills 侧有 contract 测试钉住该短语。
 */
export { DERIVED_ASSETS_NONE_DECLARATION };

/** 创作文档入队的稳定错误：`code` 给客户端，`status` 是对应的 HTTP 状态码。 */
export class CreativeDocumentTaskError extends Error {
  /** 记录稳定错误 code 与 HTTP 状态；`message` 与 `code` 相同，便于日志直接看。 */
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = "CreativeDocumentTaskError";
  }
}

/**
 * D-02 production_v1 的提案提交边界。
 *
 * 规划技能可以返回一个 JSON 候选，但它不负责持久化。本文件里的这几个函数是唯一的
 * 提交边界：解析候选、校验项目内的来源与媒体引用，然后在一个工作区事务里提交完整候选。
 * 下文的 legacy 文档目标有意保留各自的小说/文档前置条件。
 */
export interface ProductionPlanValidation {
  plan: CreativePlan;
  /** 计划的来源类型，取自 `plan.brief.source.kind`。 */
  source: CreativePlan["brief"]["source"]["kind"];
  /** 计划引用到的锚点 id（素材引用的逻辑锚）。 */
  anchorIds: string[];
  /** 来源小说 id；只有 novel / mixed 来源才有。 */
  sourceNovelId?: string;
  /** 来源章节 id；来源不含章节时为空数组。 */
  sourceChapterIds: string[];
  /** game_promo 场景里被标为真实试玩证明的资产 id，下游据此当可信素材用。 */
  trustedProofAssetIds: string[];
}

/** 技能可能把计划包在 `{ plan: … }` 里，这里只剥一层包装，不猜其他形状。 */
function planFromProposal(input: unknown): unknown {
  if (input && typeof input === "object" && !Array.isArray(input) && "plan" in input) {
    return (input as { plan?: unknown }).plan;
  }
  return input;
}

/**
 * 只解析模型给的候选，不读也不改项目状态。
 * 校验失败返回 `invalid_input` 且 `retryable: false`——模型输出本身不合法，重试同一输入没有意义。
 */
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

/** 按项目归属判断某 id 是基础素材还是衍生资产；都不在返回 `null`（视为不可用）。 */
function planAssetKind(
  db: MuvkaDb,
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

/**
 * 把候选里的引用逐个对回当前项目：项目必须存在且与计划的 `projectId` 一致；novel / mixed
 * 来源的小说与章节必须属于本项目；每个锚点资产必须存在，带 `candidateId` 时该候选必须已
 * 成功产出且有文件；game_promo 的真实试玩证明资产也必须存在。
 *
 * 只读校验，缺引用返回 `invalid_relation`，不会顺手创建任何文档或工作区。
 */
function validatePlanReferences(
  db: MuvkaDb,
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
    // 锚点指定了候选时，候选必须是同一目标、已成功且有文件——空壳候选不能作为来源。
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
 * 校验 production_v1 候选是否只引用当前项目自有、可用的来源与素材。
 * 只读：校验本身不会顺手创建任何文档。
 */
export function validateProductionPlanProposal(
  db: MuvkaDb,
  projectId: string,
  input: unknown,
): DomainResult<ProductionPlanValidation> {
  if (!projectId.trim()) return domainFailure("invalid_input", "projectId is required");
  const parsed = parseProductionPlanProposal(input);
  if (!parsed.ok) return parsed;
  return validatePlanReferences(db, projectId, parsed.value);
}

/** 提交一份计划候选所需的输入。 */
export interface CommitProductionPlanProposalInput {
  /** 模型原始输出，可带 `{ plan }` 包装。 */
  proposal: unknown;
  /** 幂等键，透传给 `saveCreativePlan` 记账。 */
  requestId: string;
  /** 批次 id，可选。 */
  batchId?: string;
  /** 计划快照引用的素材 id，可选。 */
  snapshotRefs?: string[];
}

/**
 * 校验后一次性提交整份计划；`requestId` 必填并作为幂等键。
 * 校验全部发生在工作区写入之前，因此非法输出既不会提交半份计划，也不会出现只有 Markdown 的成功。
 */
export function commitProductionPlanProposal(
  db: MuvkaDb,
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

/**
 * 批处理入口的别名：强制要求 `batchId` 后走同一个提交函数。
 * 校验都在工作区写入之前，所以模型输出有问题时不会发布半份计划，也不会出现只有 Markdown 的成功。
 */
export function commitProductionPlanBatch(
  db: MuvkaDb,
  context: OperationContext,
  input: CommitProductionPlanProposalInput & { batchId: string },
): DomainResult<{ plan: CreativePlan; workspaceId: string; revision: number }> {
  if (!input || typeof input.batchId !== "string" || !input.batchId.trim()) {
    return domainFailure("invalid_input", "batchId is required");
  }
  return commitProductionPlanProposal(db, context, input);
}

/**
 * 给客户端词典的本地化描述句柄：`key` 对应 `taskDesc_${key}`，`params` 是插值参数；
 * 纯 `description` 仍是英文基线。
 */
interface TaskDescriptionSpec {
  key: string;
  params?: Record<string, string | number>;
}

/** 入队/恢复共用的目标解析结果；`relatedObject` 是 `createOrReuseActive` 判重键的一部分。 */
interface ResolvedCreativeDocumentTarget {
  target: CreativeDocumentTarget;
  /** 项目级目标（骨架/策略/片段配方）没有集 id。 */
  episodeId?: string;
  /** 集号，用于展示文案与 payload；分集目标至少 episodeId 与它有一个能定位到集。 */
  episodeNumber?: number;
  relatedObject: { kind: string; id: string };
  /** 技能路由解析出的技能名。 */
  skill: string;
  /** 给技能的指令文本（中文），随 payload 持久化。 */
  task: string;
  /** 英文基线描述。 */
  description: string;
  /** 本地化描述句柄；老任务行可能没有。 */
  desc?: TaskDescriptionSpec;
}

/**
 * 老任务行没有 `payload.desc` 时按目标重建描述句柄：目标与集号能还原出 key 与参数就还原，
 * 参数已丢就返回 `undefined`，UI 退回英文 `description`。
 */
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

/**
 * 为某个创作文档目标入队一次生成。
 *
 * 幂等性：先校验前置材料与目标是否已有内容，再交给 `createOrReuseActive` 判重
 * （键 = type + model + relatedObject + payload 稳定序列化，只在同项目 pending/running 里找）。
 * 分集剧本额外先按目标集判重：episodeId（或老任务的 episodeNumber）命中活动任务就直接复用，
 * 所以同一集不会有两个剧本任务。复用分支只返回已有任务、不再过入口门禁，因为没有新建行。
 *
 * 失败语义：目标已有内容抛 409 `content_exists`；前置材料缺失按 `assertCreativeDocumentPrerequisites`
 * 的 code 抛错（409/404）；技能路由失败抛 409。
 * `maxRetries: 0`：首次生成失败不自动重排，重跑会撞上「已有内容」。
 * 副作用：写入一行任务；把场景解析出的 `workflowNodeId` / `workflowReviewGateId` 一并写进 payload。
 */
export function enqueueCreativeDocumentGeneration(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  projectId: string,
  input: EnqueueCreativeDocumentInput,
): CreateTaskResult {
  if (
    input.mode &&
    (input.mode !== "repair" || input.target !== "storyboard_table" || !input.episodeId)
  )
    throw new CreativeDocumentTaskError("invalid_input", 400);
  const resolved = resolveCreativeDocumentTarget(db, projectId, input);
  assertCreativeDocumentPrerequisites(db, projectId, resolved);
  const repair = input.mode === "repair";
  if (repair && isCreativeDocumentEmpty(db, projectId, resolved))
    throw new CreativeDocumentTaskError("generated_content_missing", 409);
  if (!repair && !isCreativeDocumentEmpty(db, projectId, resolved)) {
    throw new CreativeDocumentTaskError("content_exists", 409);
  }
  if (repair) {
    const active = taskCenter
      .list(projectId, ["pending", "running"])
      .find(
        (task) =>
          task.type === "creative_document_generation" &&
          task.payload?.target === "storyboard_table" &&
          task.payload?.episodeId === resolved.episodeId,
      );
    if (active) return { task: active, reused: true };
    resolved.task = `自动修订 EP${resolved.episodeNumber} 已有分镜。先读取 scriptEpisodeId=${resolved.episodeId} 的全部原镜头、storyboardAssets 原引用和 planFindings，针对真实检查证据修订。保留所有原镜头 ID、台词全文/顺序/说话人和有效引用，允许拆镜调时与必要机位修订，不改项目目标时长。用带原ID的完整集合 upsert，禁止 delete/replace；新镜使用未占用槽位。只有结构化保存通过后才更新同一集的 storyboard_table 人读表。不得仅复述原结果或删除台词消警。`;
    resolved.description = `Repair EP${resolved.episodeNumber} storyboard`;
    resolved.desc = { key: "storyboard_repair", params: { episode: resolved.episodeNumber ?? 1 } };
  }
  // 分集剧本的判重键按「目标集」而不是 relatedObject.id：老任务行没有 episodeId、
  // 只有 episodeNumber，这里两种都兼容，避免同一集被入队两次。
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
      ...(repair
        ? {
            mode: "repair",
            repairSourceFingerprint: storyboardRepairSource(db, projectId, resolved.episodeId ?? "")
              .fingerprint,
          }
        : {}),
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

/**
 * 追加片段配方行；不覆盖已有配方。
 *
 * 输入校验：`count` 必须是 `[PROMO_CLIP_PLAN_MIN_COUNT, PROMO_CLIP_PLAN_MAX_COUNT]` 内的整数，
 * 否则 400；没有完整骨架工作区抛 409 `clip_plan_skeleton_required`。
 * 幂等性：先按 payload `target === "clip_plan"` 找活动任务直接复用；新建时的判重键把已有行
 * id 与条数也写进 payload，所以配方集合变了以后再次点击会新建任务而不是误复用。
 * `maxRetries: 0`：追加语义不允许自动重跑，避免重复追加。
 */
export function enqueueClipPlanGeneration(
  db: MuvkaDb,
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
  if (!isSkeletonComplete(db, projectId)) {
    throw new CreativeDocumentTaskError("clip_plan_skeleton_required", 409);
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
      // 指令文本是给后台 agent 的硬约束：只追加不覆盖、最多读三次状态、读完立即写回；
      // 已有配方标题一并给出，避免新行重名。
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

/**
 * 创作文档 worker 的执行入口（由 `workers.ts` 注册为 `creative_document_generation` 的 worker）。
 *
 * 幂等性：目标已有内容时（`clip_plan` 除外）直接返回，不重复生成；`clip_plan` 以
 * 「写入后的行数 > 入队时记录的 `existingRowCount`」作为完成依据。
 * 写入约束：所有写入都经 `creativeDocumentWriteGuard`，越界写入返回
 * `background_generation_write_out_of_scope` 并拒绝落库。
 * 失败语义：完成校验不通过抛 500 `generated_content_missing`；前置材料在执行前再校验一次，
 * 给的是入队后材料被删掉的场景兜底。本函数不自己重试，错误交给任务中心
 *（入队时 `maxRetries: 0`，因此通常直接进 failed）。
 * 取消：`signal` 来自任务中心，技能应在长等待里传递它并及时退出。副作用：写技能产出的业务行。
 */
export async function runCreativeDocumentGeneration(
  db: MuvkaDb,
  task: TaskRow,
  signal: AbortSignal,
  runSkill: (input: BackgroundDocumentSkillInput) => Promise<unknown>,
  options?: SkeletonStageRetryOptions,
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
  if (
    task.payload?.mode === "repair" &&
    (resolved.target !== "storyboard_table" ||
      !resolved.episodeId ||
      typeof task.payload.repairSourceFingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(task.payload.repairSourceFingerprint))
  )
    throw new CreativeDocumentTaskError("invalid_creative_document_task", 400);
  const repair = task.payload?.mode === "repair" && resolved.target === "storyboard_table";
  signal.throwIfAborted();
  if (
    repair &&
    storyboardRepairSource(db, task.projectId, resolved.episodeId ?? "").fingerprint !==
      task.payload.repairSourceFingerprint
  )
    throw new CreativeDocumentTaskError("version_conflict", 409);
  if (
    repair &&
    collectStoryboardPlanFindings(db, task.projectId, resolved.episodeId ?? "").length === 0
  )
    return;
  if (!repair && !isCreativeDocumentEmpty(db, task.projectId, resolved)) return;
  const projectType = db
    .select({ projectType: projects.projectType })
    .from(projects)
    .where(eq(projects.id, task.projectId))
    .get()?.projectType;
  if (
    resolved.target === "skeleton" &&
    resolved.skill === "story-skeleton" &&
    scenarioSourceKind(resolveProjectScenario(db, projectType)) === "novel"
  ) {
    await runSkeletonGeneration(db, task, signal, resolved.skill, runSkill, options);
    return;
  }

  let repairCommitted = false;
  let repairWorkspaceCommitted = false;
  const skillOutcome = await runSkill({
    projectId: task.projectId,
    taskId: task.id,
    skill: resolved.skill,
    task: resolved.task,
    signal,
    episodeId: resolved.episodeId,
    workflowTarget: workflowTargetForBackgroundSkill(resolved),
    ...(repair
      ? {
          storyboardRepair: {
            episodeId: resolved.episodeId ?? "",
            sourceFingerprint: String(task.payload.repairSourceFingerprint ?? ""),
            onCommitted: (kind: "storyboards" | "workspace") => {
              if (kind === "storyboards") repairCommitted = true;
              else repairWorkspaceCommitted = true;
            },
          },
        }
      : {}),
    writeGuard: (kind, data, action) =>
      repair
        ? data.scriptEpisodeId === resolved.episodeId &&
          action !== "delete" &&
          action !== "replace" &&
          (kind === "storyboards" ||
            (kind === "episode_production_workspace" && data.kind === "storyboard_table"))
          ? null
          : "background_generation_write_out_of_scope"
        : creativeDocumentWriteGuard(db, task.projectId, resolved, kind, data, action),
  });

  if (
    (repair &&
      (!repairCommitted ||
        !repairWorkspaceCommitted ||
        collectStoryboardPlanFindings(db, task.projectId, resolved.episodeId ?? "").length > 0)) ||
    !isCreativeDocumentComplete(db, task.projectId, resolved, skillOutcome)
  ) {
    throw new CreativeDocumentTaskError("generated_content_missing", 500);
  }
  if (resolved.target === "storyboard_table") {
    recordStoryboardDurationOverrun(db, task, resolved.episodeId);
  }
}

/** 从任务 payload 解析目标；缺失或非法返回 `undefined`（展示层判断用，不抛错）。 */
export function creativeDocumentTargetFromTask(task: TaskRow): CreativeDocumentTarget | undefined {
  const parsed = CreativeDocumentTarget.safeParse(task.payload?.target);
  return parsed.success ? parsed.data : undefined;
}

/**
 * 工作流技能改经技能路由矩阵（slot: workflow_skill）解析——六个创作文档目标的
 * 原硬编码技能名已固化为内置路由行；场景级覆盖 = 加一行带 projectType 的配置。
 * 未命中/歧义/技能失效按原语义拒绝入队（409，fail-closed）。
 */
function workflowSkillFor(db: MuvkaDb, projectId: string, target: CreativeDocumentTarget): string {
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

/**
 * 把入队输入解析成任务要素：目标对象、技能名、指令文本与描述句柄。
 *
 * 分集剧本（`episode_script`）自己挑集：优先入参指定的集（不存在抛 404），否则挑第一个
 * 内容为空的集，都没有就用下一个可用集号——不会覆盖已写好的剧本。其余分集目标必须给
 * `episodeId`，找不到抛 404 `episode_not_found`。技能名一律经 `workflowSkillFor` 路由。
 */
function resolveCreativeDocumentTarget(
  db: MuvkaDb,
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
    // 指定了集就用它；否则选第一个空剧本的集，都填满了才用下一个新集号。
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
      task: shootingPlanTaskText(episode, projectEpisodeDurationSec(db, projectId)),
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
    task: storyboardTaskText(episode, projectEpisodeDurationSec(db, projectId)),
    description: `Generate EP${episode.episode} storyboard`,
    desc: { key: "storyboard", params: { episode: episode.episode } },
  };
}

/**
 * 单个镜头的最短秒数：视频档位的保守下限，只用来推导镜头数上限。
 * 未核实：各 provider 的实际档位不同（见 `packages/providers` 的 productionProfiles），这里取常见最短档位 5 秒，
 * 偏保守（上限偏小）；若要按所选视频模型精确推导，需要先有项目级的「当前视频档位」owner。
 */
const STORYBOARD_MIN_SHOT_SECONDS = 5;

/** 目标集时长下最多能排的镜头数：`floor(target / 最短镜头秒数)`，至少 1 个。 */
export function storyboardMaxShots(targetSec: number): number {
  if (!Number.isFinite(targetSec) || targetSec <= 0) return 1;
  return Math.max(1, Math.floor(targetSec / STORYBOARD_MIN_SHOT_SECONDS));
}

/**
 * 分镜表任务的指令文本。目标时长与镜头数上限放在任务文本里，不进 system prompt（冻结前缀不得带项目参数，
 * 见 `docs/dev-rules/agent-sessions-and-skills.md` §1）；技能约束只说「不超过任务给出的目标」。
 */
export function storyboardTaskText(
  episode: { id: string; episode: number },
  targetSec: number | null,
): string {
  const base = `为 EP${episode.episode} 生成并保存完整分镜表。只处理 scriptEpisodeId=${episode.id}。`;
  if (!targetSec || targetSec <= 0) return base;
  return `${base}本集目标时长 ${targetSec} 秒，分镜总时长必须 ≤ ${targetSec} 秒（总时长超过该目标即不合格）；按每镜至少 ${STORYBOARD_MIN_SHOT_SECONDS} 秒计，最多 ${storyboardMaxShots(targetSec)} 个镜头，合并或删减次要镜头来满足。`;
}

/**
 * 导演计划任务的指令文本。目标集时长走任务文本而不进 system prompt（冻结前缀不得带项目参数）；
 * 文案不新增「分镜」类关键词，避免 FlowGuard 误触（契约测试钉住）。
 */
export function shootingPlanTaskText(
  episode: { id: string; episode: number },
  targetSec: number | null,
): string {
  const base = `为 EP${episode.episode} 生成并保存导演计划。只处理 scriptEpisodeId=${episode.id}。`;
  if (!targetSec || targetSec <= 0) return base;
  return `${base}本集目标时长 ${targetSec} 秒，计划的总时长不得超过该目标。`;
}

/** 项目设置的每集目标时长（秒）；项目不存在或值非正时返回 null（不加约束）。 */
function projectEpisodeDurationSec(db: MuvkaDb, projectId: string): number | null {
  const value = db
    .select({ episodeDurationSec: projects.episodeDurationSec })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get()?.episodeDurationSec;
  return typeof value === "number" && value > 0 ? value : null;
}

/**
 * 分镜生成完成后核对总时长：超过目标（无容差）即把事实写进任务诊断
 * （`payload.outputDiagnostics.storyboardDurationOverrun`）。best-effort，写诊断失败不影响已完成的生成。
 */
function recordStoryboardDurationOverrun(
  db: MuvkaDb,
  task: TaskRow,
  episodeId: string | undefined,
): void {
  try {
    const targetSec = projectEpisodeDurationSec(db, task.projectId);
    if (!episodeId || !targetSec) return;
    const rows = db
      .select({ durationSec: storyboards.durationSec })
      .from(storyboards)
      .where(
        and(eq(storyboards.projectId, task.projectId), eq(storyboards.scriptEpisodeId, episodeId)),
      )
      .all();
    const totalSec = rows.reduce((sum, row) => sum + row.durationSec, 0);
    if (totalSec <= targetSec) return;
    recordTaskOutputDiagnostic(db, task, "storyboardDurationOverrun", {
      targetSec,
      totalSec,
      shotCount: rows.length,
      maxShots: storyboardMaxShots(targetSec),
    });
  } catch {
    // 诊断是附加信息，不能让已经完成的生成失败。
  }
}

/**
 * 重试/恢复路径从持久化的任务行重建目标解析结果：`payload.desc` 按原样读回，
 * 老任务行没有 `desc` 时按目标与集号重建。
 * 关键字段缺失或 payload 形状不对时抛 400 `invalid_creative_document_task`（行损坏，不猜）。
 */
function resolvedTargetFromTask(task: TaskRow): ResolvedCreativeDocumentTarget {
  const target = CreativeDocumentTarget.safeParse(task.payload?.target);
  // 重试/恢复要复用创建时存的 desc 句柄，保证任务中心展示的文案不变。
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
 * 项目级规划文档的原料来源判据。
 *
 * 小说来源场景（comic_drama）必须先有章节事件才能写骨架——那才是被改编的素材；
 * brief 来源的场景根本没有小说，若也要求章节事件，它的第一份文档就永远生成不了；
 * brief 来源的原料是项目简介（`projects.intro`），每轮的项目上下文本来就带着它。
 */
function assertSourceMaterial(db: MuvkaDb, projectId: string): void {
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

/**
 * 入队与执行共用的前置材料校验：按目标逐级要求骨架 → 改编策略 → 分集剧本 →
 * 导演计划（视听方案可替代）/本集基础资产 → 分镜表。
 * 缺什么抛对应的 409 code；分集行不存在抛 404 `episode_not_found`。
 * 入队时挡住幽灵任务，执行前再跑一次兜底「入队后材料被删」。
 */
function assertCreativeDocumentPrerequisites(
  db: MuvkaDb,
  projectId: string,
  target: ResolvedCreativeDocumentTarget,
): void {
  if (target.target === "skeleton") {
    assertSourceMaterial(db, projectId);
    return;
  }
  if (target.target === "strategy") {
    if (!isSkeletonComplete(db, projectId)) {
      throw new CreativeDocumentTaskError("story_skeleton_required", 409);
    }
    assertSourceMaterial(db, projectId);
    return;
  }
  if (target.target === "clip_plan") {
    if (!isSkeletonComplete(db, projectId)) {
      throw new CreativeDocumentTaskError("clip_plan_skeleton_required", 409);
    }
    return;
  }
  if (target.target === "episode_script") {
    if (!isSkeletonComplete(db, projectId)) {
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

/**
 * 目标是否还没有内容（空 = 允许首次生成）。`clip_plan` 例外：永远返回 false，
 * 它按追加语义处理，空工作区也能再追加。内容类判断都 trim 后比较（纯空白视为没有内容），
 * 计数类只看行数。
 */
function isCreativeDocumentEmpty(
  db: MuvkaDb,
  projectId: string,
  target: ResolvedCreativeDocumentTarget,
): boolean {
  switch (target.target) {
    case "skeleton":
      return !isSkeletonComplete(db, projectId);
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

/**
 * 目标是否已经产出结果。除衍生资产外，「不再为空」即完成；分镜表还要求表文档存在
 * （有分镜行但没表文档不算完成）。衍生资产走三分支契约，见下面的注释。
 */
function isCreativeDocumentComplete(
  db: MuvkaDb,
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

/**
 * 后台技能写入的唯一闸门：返回 `null` 放行，否则返回拒绝 code 字符串。
 * 放行条件都是「写入类型与目标匹配」且（分集目标）`scriptEpisodeId` / `episode` 指向目标集；
 * 首次生成目标在已有内容时返回 `content_exists`（技能重跑不会覆盖旧文档）；
 * 其余一律 `background_generation_write_out_of_scope`。
 */
function creativeDocumentWriteGuard(
  db: MuvkaDb,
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

/**
 * 项目级工作区某类正文（trim 后）；没有行或内容为空白都返回空串，
 * 调用方只用空串表示「没有内容」。
 */
function workspaceContent(db: MuvkaDb, projectId: string, kind: string): string {
  return (
    db
      .select({ content: scriptWorkspaces.content })
      .from(scriptWorkspaces)
      .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind)))
      .get()
      ?.content.trim() ?? ""
  );
}

/**
 * 分集正文（trim 后）：优先用 `episodeId` 定位；老任务行没有 id 时回落到集号。
 * 两者都取不到返回空串。
 */
function episodeContent(
  db: MuvkaDb,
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

/** 某集某类制作工作区正文（trim 后）；没有集 id 视为没有内容，返回空串。 */
function episodeWorkspaceContent(
  db: MuvkaDb,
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
  db: MuvkaDb,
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

/** 本集分镜行数；没有集 id 返回 0（空集视为可生成）。 */
function storyboardCount(db: MuvkaDb, projectId: string, episodeId: string | undefined): number {
  if (!episodeId) return 0;
  return db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .all().length;
}

/**
 * 后台创作任务已经知道自己要产出什么对象，所以显式把对象传给工作流路由；
 * 否则技能只拿到一个 episodeId，会被当成 `script_episode` 目标，在按场景编排的工作流里
 * 把生产类技能路由回剧本阶段。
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
