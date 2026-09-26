/**
 * 游戏宣发片段流水线：片段状态机、交付/本地化计划、hook 换头实验，以及两相批次编排。
 *
 * 数据通道：`promoBatchView` 与 `dataObjects/promoBatchCommands` 消费这里导出的阶段常量与类型；
 * 状态机、交付计划与 hook 换头 API 目前只由集成测试注入执行器调用，没有路由或 worker 直接使用。
 * 边界：本模块不注册 worker、不直接调用 provider；建任务与重试都委托 `TaskCenter`，本地端点的串行
 * 由 `schedulerPolicy` 的租约负责。
 * 不变量：
 *   1. 被 `promoClipPipeline.test.ts` 按源码文本扫描：源码里不得出现批量等待、自建 worker/线程池、
 *      或第三方并发限制库的字样（具体禁用字样见该测试，改注释时别把它们写回来）。
 *   2. 被 `promoLiteralBoundaries.test.ts` 按源码文本扫描：不得出现带中文的字符串相等比较。
 *   3. 同一媒体目标只有一个活动任务：目标由 {@link promoClipTargetId} 编码，跨批次复用同一行任务。
 *   4. 阶段只能由任务成功事件推进；重复与过期的成功/失败事件都是幂等空操作。
 */

import type { MarkArtLandDb } from "@markartland/db";
import { ClipBriefSchema, type CreativeTags } from "@markartland/shared";
import type { CreateTaskResult, TaskCenter } from "@markartland/tasks";
import { admitEpisodeContinuity } from "./continuityAdmission";
import { type OperationContext, domainFailure } from "./dataObjects/contracts";
import {
  type DeliveryVariantComparison,
  type PromoteVariantMemberInput,
  addVariantMember,
  createVariantGroup,
  promoteVariantMember,
  readVariantComparison,
  regenerateVariantMember,
} from "./dataObjects/variantGroupCommands";
import { DeliveryGateAssertionError, assertProjectDeliveryGate } from "./deliveryGateAssertion";
import { buildPromoHookSwapFfmpegArgs } from "./ffmpeg";
import {
  type LocalEndpointKind,
  type LocalEndpointLeaseOptions,
  localEndpointLease,
} from "./schedulerPolicy";

/** 交付画幅取值域；B6/D-091 只做横竖两种，不做方形。 */
export const PROMO_DELIVERY_ASPECTS = ["16:9", "9:16"] as const;
/** 交付语言取值域；每条成片都要在这两种语言下各出一版。 */
export const PROMO_DELIVERY_LOCALES = ["zh", "en"] as const;

/** D-063 定义的片段阶段；`briefed` 是入口，`done` 与 `blocked` 是终态。 */
export const PROMO_CLIP_STAGES = [
  "briefed",
  "script",
  "shooting_plan",
  "storyboard",
  "keyframe",
  "track_prompt",
  "video",
  "done",
  "blocked",
] as const;

/** 片段阶段取值，与 `PROMO_CLIP_STAGES` 一致。 */
export type PromoClipStage = (typeof PROMO_CLIP_STAGES)[number];
type PromoClipWorkStage = Exclude<PromoClipStage, "briefed" | "done" | "blocked">;

/**
 * 片段所有者唯一允许排的任务类型，全部在 `registerWorkers` 注册过。
 * 场景里被禁用的任务类型不在这个映射中，因此不可能经由本状态机变得可达。
 */
export type PromoClipWorkerTaskType =
  | "creative_document_generation"
  | "storyboard_image_generation"
  | "prompt_generation"
  | "video_generation";

/** 片段流水线状态机的对外快照；`state` 是活对象，读取即当前值。 */
export interface PromoClipPipelineState {
  projectId: string;
  clipId: string;
  stage: PromoClipStage;
  /** 当前阶段的任务 id；null 表示阶段之间（没有在跑的任务）。 */
  activeTaskId: string | null;
  /** 当前任务中心任务已经消耗掉的重试次数。 */
  retryCount: number;
  /** 批次快照：运行期不再去读可能变化的全局设置。 */
  maxRetries: number;
  /** 卡住原因，只在 `blocked` 阶段有值。 */
  blockedReason?: string;
}

/** 交给调用方注入的 `createTask` 的任务描述（不含批次归属）。 */
export interface PromoClipTaskInput {
  projectId: string;
  clipId: string;
  stage: PromoClipWorkStage;
  type: PromoClipWorkerTaskType;
  relatedObject: { kind: string; id: string };
  payload: {
    pipeline: "game_promo_clip";
    clipId: string;
    stage: PromoClipWorkStage;
    target: string;
    sourceTaskId?: string;
  };
  maxRetries: number;
}

/** 建成片段任务所需的全部信息；`batchId` 只作编排元数据，视频阶段必须带 `continuity`。 */
export interface PromoClipTaskCreationInput {
  projectId: string;
  /** 批次归属只是编排元数据，不参与任务身份判定：同一媒体目标跨批次复用同一行任务。 */
  batchId: string;
  clipId: string;
  scriptEpisodeId: string;
  /** 交付画幅，取值 `16:9` 或 `9:16`；参与任务身份，所以同一片段的两种画幅各占一行任务。 */
  aspectRatio: PromoDeliveryAspect;
  storyboardRowId: string;
  stage: PromoClipWorkStage;
  type: PromoClipWorkerTaskType;
  model?: string | null;
  description?: string;
  maxRetries?: number;
  sourceTaskId?: string;
  continuity?: PromoContinuityContext;
}

/** 连续性准入所需的上下文：库句柄、剧集 id 与批次级确认。 */
export interface PromoContinuityContext {
  db: MarkArtLandDb;
  episodeId: string;
  /** 批次的连续性确认；只有显式 true 才当已确认。 */
  confirmed?: boolean;
}

/**
 * 在排片前查连续性准入。
 *
 * 返回 null 表示可以继续；否则返回稳定 code（缺剧集、准入失败都用 `continuity_unavailable` 兜底）。
 * 没传连续性上下文时直接放行——不带剧集的调用方由别的准入层负责。
 */
function continuityDenial(
  projectId: string,
  continuity: PromoContinuityContext | undefined,
): string | null {
  if (!continuity) return null;
  const episodeId = continuity.episodeId.trim();
  if (!episodeId) return "continuity_unavailable";
  const admission = admitEpisodeContinuity(continuity.db, {
    projectId,
    episodeId,
    confirmed: continuity.confirmed === true,
  });
  if (!admission.ok) return admission.code;
  return admission.value.decision === "ready"
    ? null
    : (admission.value.errorCode ?? "continuity_unavailable");
}

/** 片段任务的媒体目标类型；`schedulerPolicy` 按它算 serial key。 */
export const PROMO_CLIP_SERIAL_KIND = "promo_clip_target";

/** 稳定的媒体目标标识：所有指向同一输出（剧集 × 画幅 × 分镜行）的批次共用它。 */
export function promoClipTargetId(
  input: Pick<PromoClipTaskCreationInput, "scriptEpisodeId" | "aspectRatio" | "storyboardRowId">,
): string {
  return `${input.scriptEpisodeId}:${input.aspectRatio}:${input.storyboardRowId}`;
}

/** 已排出的任务记录（id、阶段与类型），按排出顺序追加。 */
export interface PromoClipCreatedTask {
  id: string;
  stage: PromoClipWorkStage;
  type: PromoClipWorkerTaskType;
}

/** 片段流水线的对外接口：读状态、读已排任务，并接收任务终态事件。 */
export interface PromoClipPipeline {
  readonly state: PromoClipPipelineState;
  readonly tasks: readonly PromoClipCreatedTask[];
  start(): PromoClipPipelineState;
  onTaskSucceeded(taskId: string): PromoClipPipelineState;
  onTaskFailed(taskId: string, reason: unknown): PromoClipPipelineState;
}

/** 失败分类：瞬时（可重试）与确定性（重试无用）。 */
export type PromoClipFailureClass = "transient" | "deterministic";

interface RetryDirective {
  retry?: unknown;
}

interface FailureRecord extends RetryDirective {
  code?: unknown;
  message?: unknown;
  status?: unknown;
  statusCode?: unknown;
  httpStatus?: unknown;
}

/**
 * 失败分类沿用任务中心既有的重试契约：显式的 `retry.retry` 指令优先；否则只认已知的传输类
 * 与确定性 code/状态码，不另造一套错误码词汇。
 *
 * 判定顺序：配额类 code → 确定性关键字 → 5xx/408/425/429 算瞬时 → 其余 4xx 算确定性 →
 * 网络类关键字算瞬时；都不命中时按瞬时处理（见下）。
 */
export function classifyPromoClipFailure(reason: unknown): PromoClipFailureClass {
  if (reason && typeof reason === "object") {
    const record = reason as FailureRecord;
    if (record.retry && typeof record.retry === "object") {
      const retry = record.retry as RetryDirective;
      if (retry.retry === false) return "deterministic";
      if (retry.retry === true) return "transient";
    }

    const code = String(record.code ?? "").toLowerCase();
    const message = String(record.message ?? (reason instanceof Error ? reason.message : reason));
    const normalized = `${code} ${message}`.toLowerCase();
    const status = Number(record.status ?? record.statusCode ?? record.httpStatus);

    if (code === "quota_exceeded" || code === "insufficient_quota") {
      return "deterministic";
    }
    if (
      /model_not_configured|dependency_missing|missing_dependency|invalid_input|unauthorized|forbidden|authentication|auth_failed|invalid_credentials|quota_exceeded|insufficient_quota/.test(
        normalized,
      )
    ) {
      return "deterministic";
    }
    if (
      Number.isInteger(status) &&
      (status >= 500 || status === 408 || status === 425 || status === 429)
    ) {
      return "transient";
    }
    if (Number.isInteger(status) && status >= 400 && status < 500) return "deterministic";
    if (
      /network|timeout|timed out|econn|etimedout|fetch failed|connection reset|5xx/.test(normalized)
    ) {
      return "transient";
    }
  }

  // 任务中心默认会重试普通 worker 错误；没有明确确定性标记的错误保持这个既有行为。
  return "transient";
}

/** 任务中心重试后的任务快照；字段用于与状态机的记账逐项核对。 */
export interface PromoClipRetriedTask {
  id: string;
  /** 任务中心记账后的累计重试次数，必须恰好比本状态机当前值多 1。 */
  retryCount: number;
  maxRetries: number;
  state: "pending" | "running";
}

/** 批次终态：全部片段成功为 `completed`，有片段被卡为 `completed_with_failures`。 */
export type PromoBatchTerminalState = "completed" | "completed_with_failures";

/** 汇总各片段终态，不另存一份逐项状态。还有片段没进终态时返回 null。 */
export function getPromoBatchTerminalState(
  states: readonly PromoClipPipelineState[],
): PromoBatchTerminalState | null {
  if (states.length === 0 || states.some((state) => !["done", "blocked"].includes(state.stage))) {
    return null;
  }
  return states.some((state) => state.stage === "blocked")
    ? "completed_with_failures"
    : "completed";
}

interface PromoClipStageTaskPlan {
  type: PromoClipWorkerTaskType;
  /** 相关对象类型，用于任务中心展示与关联，不参与身份判定。 */
  relatedObjectKind: string;
  /** 写进任务 payload 的阶段名，worker 与 UI 的 i18n key 都按它取值。 */
  target: string;
}

const PROMO_CLIP_STAGE_TASKS: Record<PromoClipWorkStage, PromoClipStageTaskPlan> = {
  script: {
    type: "creative_document_generation",
    relatedObjectKind: "script_episode",
    target: "episode_script",
  },
  shooting_plan: {
    type: "creative_document_generation",
    relatedObjectKind: "episode_workspace",
    target: "shooting_plan",
  },
  storyboard: {
    type: "creative_document_generation",
    relatedObjectKind: "storyboard_table",
    target: "storyboard_table",
  },
  keyframe: {
    type: "storyboard_image_generation",
    relatedObjectKind: "storyboard",
    target: "keyframe",
  },
  track_prompt: {
    type: "prompt_generation",
    relatedObjectKind: "video_track",
    target: "video_track",
  },
  video: {
    type: "video_generation",
    relatedObjectKind: "video_track",
    target: "video_track",
  },
};

/**
 * 流水线与任务中心之间的适配层。
 *
 * 任务中心仍是去重与调度的唯一所有者；`batchId` 故意不进等价载荷，所以两个批次会共用同一行任务。
 * 目标元组（剧集 × 画幅 × 分镜行）编码进 `relatedObject`，供 `schedulerPolicy` 的 serial key 使用。
 * 视频阶段强制要求连续性上下文，缺了或准入不过都直接抛错，绝不建任务。
 */
export function createPromoClipTask(
  taskCenter: Pick<TaskCenter, "createOrReuseActive">,
  input: PromoClipTaskCreationInput,
): CreateTaskResult {
  const plan = PROMO_CLIP_STAGE_TASKS[input.stage];
  if (input.stage === "video") {
    if (!input.continuity) throw new Error("continuity_unavailable");
    const denial = continuityDenial(input.projectId, input.continuity);
    if (denial) throw new Error(denial);
  }
  return taskCenter.createOrReuseActive({
    projectId: input.projectId,
    type: input.type,
    relatedObject: {
      kind: PROMO_CLIP_SERIAL_KIND,
      id: promoClipTargetId(input),
    },
    model: input.model ?? null,
    description: input.description ?? `Game promo clip ${input.clipId} · ${input.stage}`,
    payload: {
      desc: { key: `promo_stage_${input.stage}`, params: { clip: input.clipId } },
      pipeline: "game_promo_clip",
      clipId: input.clipId,
      stage: input.stage,
      target: plan.target,
      scriptEpisodeId: input.scriptEpisodeId,
      aspectRatio: input.aspectRatio,
      storyboardRowId: input.storyboardRowId,
      ...(input.sourceTaskId ? { sourceTaskId: input.sourceTaskId } : {}),
    },
    maxRetries: input.maxRetries ?? 2,
  });
}

const PROMO_CLIP_STAGE_ORDER: readonly PromoClipStage[] = [
  "briefed",
  "script",
  "shooting_plan",
  "storyboard",
  "keyframe",
  "track_prompt",
  "video",
  "done",
];

/** 取下一个工作阶段；排在最后一个工作阶段之后返回 `done`。 */
function nextPromoClipStage(stage: PromoClipWorkStage): PromoClipStage {
  const index = PROMO_CLIP_STAGE_ORDER.indexOf(stage);
  return PROMO_CLIP_STAGE_ORDER[index + 1] ?? "done";
}

/** 失败原因归一：异常的 message 优先，没有就用字符串本身，都没有才回落到通用 code。 */
function errorReason(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason;
  return "promo_clip_task_failed";
}

/**
 * D-063 片段阶段迁移的唯一所有者。
 *
 * 调用方注入任务中心适配器，所以本模块不重复注册 worker、也不绕过任务中心。任务成功事件是推进
 * 下一阶段的唯一途径；过期或重复的事件是幂等空操作。
 * `maxRetries` 非有限值时按 2 处理，负数与小数被规整为非负整数。
 */
export function createPromoClipPipeline(input: {
  projectId: string;
  clipId: string;
  brief: unknown;
  createTask: (task: PromoClipTaskInput) => { id: string };
  maxRetries?: number;
  /** 把真正的重试迁移委托给 `TaskCenter.retry`。 */
  retryTask?: (taskId: string) => PromoClipRetriedTask | null;
  /** 绑定剧集的调用方：开始与排视频任务两处都重查同一个准入所有者。 */
  continuity?: PromoContinuityContext;
}): PromoClipPipeline {
  const maxRetries = Number.isFinite(input.maxRetries)
    ? Math.max(0, Math.floor(input.maxRetries ?? 2))
    : 2;
  const state: PromoClipPipelineState = {
    projectId: input.projectId,
    clipId: input.clipId,
    stage: "briefed",
    activeTaskId: null,
    retryCount: 0,
    maxRetries,
  };
  const tasks: PromoClipCreatedTask[] = [];

  // 终态收口：清掉活动任务 id，避免后续事件被当成当前阶段的事件。
  const block = (reason: unknown): PromoClipPipelineState => {
    state.stage = "blocked";
    state.activeTaskId = null;
    state.blockedReason = errorReason(reason);
    return state;
  };

  /**
   * 排下一阶段：视频阶段先重查连续性准入；建任务抛错或返回空 id 都收成 blocked，
   * 不留「阶段已切、任务没建」的半开状态。
   */
  const enqueue = (stage: PromoClipWorkStage, sourceTaskId?: string): PromoClipPipelineState => {
    const plan = PROMO_CLIP_STAGE_TASKS[stage];
    try {
      if (stage === "video") {
        const denial = continuityDenial(input.projectId, input.continuity);
        if (denial) return block(denial);
      }
      const created = input.createTask({
        projectId: input.projectId,
        clipId: input.clipId,
        stage,
        type: plan.type,
        relatedObject: { kind: plan.relatedObjectKind, id: input.clipId },
        payload: {
          pipeline: "game_promo_clip",
          clipId: input.clipId,
          stage,
          target: plan.target,
          ...(sourceTaskId ? { sourceTaskId } : {}),
        },
        maxRetries,
      });
      if (!created.id.trim()) return block("promo_clip_task_id_missing");
      tasks.push({ id: created.id, stage, type: plan.type });
      state.stage = stage;
      state.activeTaskId = created.id;
      state.retryCount = 0;
      state.blockedReason = undefined;
      return state;
    } catch (reason) {
      return block(reason);
    }
  };

  return {
    state,
    tasks,
    start: () => {
      // 只在入口且没有活动任务时启动一次；重复调用是空操作。
      if (state.stage !== "briefed" || state.activeTaskId) return state;
      const denial = continuityDenial(input.projectId, input.continuity);
      if (denial) return block(denial);
      const brief = ClipBriefSchema.safeParse(input.brief);
      if (!brief.success) {
        return block(brief.error.issues[0]?.message ?? "clip_brief_invalid");
      }
      return enqueue("script");
    },
    onTaskSucceeded: (taskId) => {
      // 只认当前活动任务的成功事件；终态或过期事件一律忽略。
      if (state.stage === "blocked" || state.stage === "done" || state.activeTaskId !== taskId) {
        return state;
      }
      const active = tasks.find((task) => task.id === taskId);
      if (!active) return state;
      state.activeTaskId = null;
      state.retryCount = 0;
      const nextStage = nextPromoClipStage(active.stage);
      // 最后一个工作阶段成功即收 done，不再排任务。
      if (nextStage === "done") {
        state.stage = "done";
        return state;
      }
      if (nextStage === "briefed" || nextStage === "blocked") {
        return block("promo_clip_stage_transition_invalid");
      }
      return enqueue(nextStage, taskId);
    },
    onTaskFailed: (taskId, reason) => {
      // 同样只处理当前活动任务；确定性失败与重试额度用尽都立刻 blocked。
      if (state.stage === "blocked" || state.stage === "done" || state.activeTaskId !== taskId) {
        return state;
      }
      if (classifyPromoClipFailure(reason) === "deterministic") return block(reason);
      if (state.retryCount >= state.maxRetries || !input.retryTask) return block(reason);

      try {
        const retried = input.retryTask(taskId);
        const nextRetryCount = state.retryCount + 1;
        // 校验任务中心的重试记账与预期完全一致：同 id、已回到 pending、次数恰好加一且没超双方上限。
        // 对不上就保守地按失败收口，不把状态机留在一个没人能解释的位置。
        if (
          !retried ||
          retried.id !== taskId ||
          retried.state !== "pending" ||
          retried.retryCount !== nextRetryCount ||
          retried.retryCount > Math.min(state.maxRetries, retried.maxRetries)
        ) {
          return block(reason);
        }
        state.retryCount = retried.retryCount;
        state.activeTaskId = taskId;
        state.blockedReason = undefined;
        return state;
      } catch {
        return block(reason);
      }
    },
  };
}

/** 交付画幅类型；取值见 `PROMO_DELIVERY_ASPECTS`。 */
export type PromoDeliveryAspect = (typeof PROMO_DELIVERY_ASPECTS)[number];
/** 交付语言类型；取值见 `PROMO_DELIVERY_LOCALES`。 */
export type PromoDeliveryLocale = (typeof PROMO_DELIVERY_LOCALES)[number];

/** 一条待跑的成片计划：key 形如 `video:片段:画幅`，同一 key 对应一条视频任务。 */
export interface PromoVideoGenerationTaskPlan {
  type: "video_generation";
  taskKey: string;
  clipId: string;
  aspect: PromoDeliveryAspect;
}

/** 一条本地化成片计划；`sourceVideoTaskKey` 指回复用同一条视频字节的上游计划。 */
export interface PromoCompositeTaskPlan {
  type: "video_composite";
  taskKey: string;
  clipId: string;
  aspect: PromoDeliveryAspect;
  locale: PromoDeliveryLocale;
  sourceVideoTaskKey: string;
}

/**
 * 生成交付计划：每个片段 × 画幅一条视频任务，每条视频再按语言展开一条合成任务。
 *
 * 三个维度任一为空都抛 `promo_delivery_dimensions_required`——空维度会产出零任务，属于调用错误。
 * 纯函数，不建任务。
 */
export function buildPromoDeliveryPlan(input: {
  clipIds: string[];
  aspects: PromoDeliveryAspect[];
  locales: PromoDeliveryLocale[];
}): {
  videoTasks: PromoVideoGenerationTaskPlan[];
  compositeTasks: PromoCompositeTaskPlan[];
} {
  if (input.clipIds.length === 0 || input.aspects.length === 0 || input.locales.length === 0) {
    throw new Error("promo_delivery_dimensions_required");
  }
  const videoTasks = input.clipIds.flatMap((clipId) =>
    input.aspects.map((aspect) => ({
      type: "video_generation" as const,
      taskKey: `video:${clipId}:${aspect}`,
      clipId,
      aspect,
    })),
  );
  const compositeTasks = videoTasks.flatMap((videoTask) =>
    input.locales.map((locale) => ({
      type: "video_composite" as const,
      taskKey: `composite:${videoTask.clipId}:${videoTask.aspect}:${locale}`,
      clipId: videoTask.clipId,
      aspect: videoTask.aspect,
      locale,
      sourceVideoTaskKey: videoTask.taskKey,
    })),
  );
  return { videoTasks, compositeTasks };
}

/** 一条本地化成片：复用同一段视频字节，配该语言的音频与叠加文案。 */
export interface PromoLocaleVariant {
  clipId: string;
  aspect: PromoDeliveryAspect;
  locale: PromoDeliveryLocale;
  videoBytes: Uint8Array;
  audioBytes: Uint8Array;
  overlayText: string;
}

/**
 * 按语言展开本地化变体：视频字节复用，音频与叠加文案各语言一份。
 *
 * 字节用 `slice` 复制，变体之间不共享缓冲区，避免下游原地改写互相污染。
 * 缺该语言的音频或叠加文案就抛错——宁可现在失败，也不要产出静默的错版成片。
 */
export function buildPromoLocaleVariants(input: {
  clipId: string;
  aspect: PromoDeliveryAspect;
  videoBytes: Uint8Array;
  audioByLocale: Record<PromoDeliveryLocale, Uint8Array>;
  overlayTextByLocale: Record<PromoDeliveryLocale, string>;
  locales: PromoDeliveryLocale[];
}): PromoLocaleVariant[] {
  return input.locales.map((locale) => {
    const audioBytes = input.audioByLocale[locale];
    const overlayText = input.overlayTextByLocale[locale];
    if (!audioBytes) throw new Error(`promo_locale_audio_missing:${locale}`);
    if (!overlayText?.trim()) throw new Error(`promo_locale_overlay_missing:${locale}`);
    return {
      clipId: input.clipId,
      aspect: input.aspect,
      locale,
      videoBytes: input.videoBytes.slice(),
      audioBytes: audioBytes.slice(),
      overlayText,
    };
  });
}

/** 一个 body 最多挂 5 个 hook：每个 hook 会多出一条成片计划，上限是为了不让队列按片段数膨胀。 */
export const PROMO_MAX_HOOKS = 5;

/** 一个独立 hook 单元：id、媒体字节与归属标签。 */
export interface PromoHookVariant {
  id: string;
  bytes: Uint8Array;
  tags: Readonly<Record<string, string>>;
}

/** 换头实验的状态：一段共享 body 加一组 hook。 */
export interface PromoHookSwapState {
  /** 所有 hook 共用的 body 字节，换头时原样带上。 */
  bodyBytes: Uint8Array;
  hooks: readonly PromoHookVariant[];
}

/** hook id 不能为空白；失败抛 `promo_hook_id_required`。 */
function assertPromoHookId(id: string): void {
  if (!id.trim()) throw new Error("promo_hook_id_required");
}

/** hook 字节必须是非空 `Uint8Array`；失败抛 `promo_hook_bytes_required`。 */
function assertPromoHookBytes(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("promo_hook_bytes_required");
  }
}

/** 校验 hook 集合：非空、不超 {@link PROMO_MAX_HOOKS}、id 都非空白且互不重复。 */
function assertPromoHookCount(hooks: readonly PromoHookVariant[]): void {
  if (hooks.length === 0) throw new Error("promo_hook_count_required");
  if (hooks.length > PROMO_MAX_HOOKS) throw new Error("promo_hook_count_exceeded");
  const ids = hooks.map((hook) => hook.id);
  if (ids.some((id) => !id.trim())) throw new Error("promo_hook_id_required");
  if (new Set(ids).size !== ids.length) throw new Error("promo_hook_id_duplicate");
}

/** 生成一个独立 hook；这里故意不带 body，body 由换头状态统一持有。 */
export function generatePromoHook(input: {
  id: string;
  tags: Readonly<Record<string, string>>;
  generate: () => Uint8Array;
}): PromoHookVariant {
  assertPromoHookId(input.id);
  const bytes = input.generate();
  assertPromoHookBytes(bytes);
  return { id: input.id, bytes, tags: { ...input.tags } };
}

/** 登记一组有上限的 hook 单元，共享同一段 body；body 为空或 hook 数量不合法都抛错。 */
export function createPromoHookSwapState(input: {
  bodyBytes: Uint8Array;
  hooks: readonly PromoHookVariant[];
}): PromoHookSwapState {
  if (!(input.bodyBytes instanceof Uint8Array) || input.bodyBytes.length === 0) {
    throw new Error("promo_body_bytes_required");
  }
  assertPromoHookCount(input.hooks);
  return { bodyBytes: input.bodyBytes, hooks: [...input.hooks] };
}

/** 只重生成一个 hook 的字节，body 与其余 hook 对象保持原引用；hook 不存在抛错。 */
export function regeneratePromoHook(
  state: PromoHookSwapState,
  hookId: string,
  generate: (previous: PromoHookVariant) => Uint8Array,
): PromoHookSwapState {
  const index = state.hooks.findIndex((hook) => hook.id === hookId);
  if (index < 0) throw new Error(`promo_hook_not_found:${hookId}`);
  const previous = state.hooks[index];
  if (!previous) throw new Error(`promo_hook_not_found:${hookId}`);
  const bytes = generate(previous);
  assertPromoHookBytes(bytes);
  return {
    bodyBytes: state.bodyBytes,
    hooks: state.hooks.map((hook, hookIndex) => (hookIndex === index ? { ...hook, bytes } : hook)),
  };
}

/** 只给一个 hook 合并归属标签，不动媒体字节；hook 不存在抛错。 */
export function tagPromoHook(
  state: PromoHookSwapState,
  hookId: string,
  tags: Readonly<Record<string, string>>,
): PromoHookSwapState {
  const index = state.hooks.findIndex((hook) => hook.id === hookId);
  if (index < 0) throw new Error(`promo_hook_not_found:${hookId}`);
  return {
    bodyBytes: state.bodyBytes,
    hooks: state.hooks.map((hook, hookIndex) =>
      hookIndex === index ? { ...hook, tags: { ...hook.tags, ...tags } } : hook,
    ),
  };
}

/** 一条 hook 换头合成计划：输入路径、输出路径与现成的 ffmpeg 参数。 */
export interface PromoHookSwapPlanItem {
  hookId: string;
  hookPath: string;
  bodyPath: string;
  outputPath: string;
  tags: Readonly<Record<string, string>>;
  ffmpegArgs: string[];
}

/** 交付维度的别名集合：这些轴值属于原生交付扇出，不能当实验轴。 */
const PROMO_DELIVERY_DIMENSIONS = new Set(["aspect", "aspect_ratio", "locale", "language"]);

/** 血缘实验里的一个成员：指向某个 hook，并带上它的实验轴取值与标签。 */
export interface PromoHookVariantLineageMember {
  /** 必须能在共享 body 的换头状态里定位到一个 hook。 */
  hookId: string;
  /** 本次实验唯一要变的取值；画幅与语言永远不能当实验轴。 */
  axisValue: string;
  creativeTags: CreativeTags;
  taskId?: string | null;
  gateRunId?: string | null;
  outcome?: Record<string, unknown> | null;
}

/** 血缘操作的公共作用域：库、上下文、批次与片段的共享 body 身份。 */
export interface PromoHookVariantLineageScope {
  db: MarkArtLandDb;
  context: OperationContext;
  batchId: string;
  clipId: string;
  /** 被所有 hook 复用的 body 的稳定标识；字节仍放在 `hookSwap` 里。 */
  sharedBodyId: string;
  hookSwap: PromoHookSwapState;
  aspectRatio: PromoDeliveryAspect;
  locale: PromoDeliveryLocale;
}

/** 建实验组：作用域加组键、实验轴与基线成员。 */
export interface CreatePromoHookVariantGroupInput extends PromoHookVariantLineageScope {
  groupKey: string;
  axis: string;
  baseline: PromoHookVariantLineageMember;
}

/** 往已有组里加一个成员。 */
export interface AddPromoHookVariantMemberInput extends PromoHookVariantLineageScope {
  groupId: string;
  member: PromoHookVariantLineageMember;
}

/** 替换组里的一个成员。 */
export interface RegeneratePromoHookVariantMemberInput extends AddPromoHookVariantMemberInput {
  memberId: string;
}

/** 归一化血缘文本：trim 后为空的按没有处理。 */
function requiredPromoLineageText(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

/** 判断轴值是否是交付维度（画幅/语言的别名），大小写与空白不敏感。 */
function isPromoDeliveryDimension(axis: string): boolean {
  return PROMO_DELIVERY_DIMENSIONS.has(axis.trim().toLowerCase());
}

/**
 * 把血缘成员投影成聚合命令的入参；任何一处对不上都返回 null。
 *
 * 校验点：body 与 hook 必须存在、轴值/批次/片段非空、标签里的 hook 变体与画幅必须与作用域一致——
 * 这样聚合层不会记录一条挂错 hook 或错画幅的成员。调用方把 null 统一转成 `invalid_input`。
 */
function promoHookVariantMemberInput(
  scope: PromoHookVariantLineageScope,
  member: PromoHookVariantLineageMember,
) {
  if (!(scope.hookSwap.bodyBytes instanceof Uint8Array) || scope.hookSwap.bodyBytes.length === 0) {
    return null;
  }
  const hook = scope.hookSwap.hooks.find((candidate) => candidate.id === member.hookId);
  if (!hook) return null;
  const axisValue = requiredPromoLineageText(member.axisValue);
  const batchId = requiredPromoLineageText(scope.batchId);
  const clipId = requiredPromoLineageText(scope.clipId);
  if (
    !axisValue ||
    !batchId ||
    !clipId ||
    member.creativeTags.hookVariantId !== hook.id ||
    member.creativeTags.aspect !== scope.aspectRatio
  ) {
    return null;
  }
  return {
    candidateKind: "promo_hook",
    candidateId: hook.id,
    axisValue,
    aspectRatio: scope.aspectRatio,
    locale: scope.locale,
    batchId,
    clipId,
    taskId: requiredPromoLineageText(member.taskId),
    gateRunId: requiredPromoLineageText(member.gateRunId),
    tags: { ...member.creativeTags },
    outcome: member.outcome ?? null,
  };
}

/**
 * 为 hook 实验建立持久基线，但不把画幅/语言的交付扇出当成实验维度。
 *
 * 换头状态提供唯一 body，成员范围限定在它已有的 hook 内；轴值是交付维度或血缘不完整时返回
 * `invalid_input`，不落库。目标类型固定为 `promo_shared_body`。
 */
export function createPromoHookVariantGroup(
  input: CreatePromoHookVariantGroupInput,
): ReturnType<typeof createVariantGroup> {
  const groupKey = requiredPromoLineageText(input.groupKey);
  const axis = requiredPromoLineageText(input.axis);
  const sharedBodyId = requiredPromoLineageText(input.sharedBodyId);
  const baseline = promoHookVariantMemberInput(input, input.baseline);
  if (!groupKey || !axis || !sharedBodyId || !baseline) {
    return domainFailure("invalid_input", "promo hook variant lineage is incomplete");
  }
  if (isPromoDeliveryDimension(axis)) {
    return domainFailure(
      "invalid_input",
      "aspect and locale are delivery dimensions, not experiment axes",
    );
  }
  return createVariantGroup(input.db, input.context, {
    groupKey,
    targetKind: "promo_shared_body",
    targetId: sharedBodyId,
    axis,
    baseline,
  });
}

/** 把一个已有 hook 加进共享 body 的血缘，原生交付维度保持不变。 */
export function addPromoHookVariantMember(
  input: AddPromoHookVariantMemberInput,
): ReturnType<typeof addVariantMember> {
  const groupId = requiredPromoLineageText(input.groupId);
  const member = promoHookVariantMemberInput(input, input.member);
  if (!groupId || !member) {
    return domainFailure("invalid_input", "promo hook variant member is incomplete");
  }
  return addVariantMember(input.db, input.context, groupId, member);
}

/**
 * 只替换一个非基线 hook 成员。
 *
 * 聚合命令只会把它的前任标成被取代；共享 body、基线与兄弟 hook 都不动。
 */
export function regeneratePromoHookVariantMember(
  input: RegeneratePromoHookVariantMemberInput,
): ReturnType<typeof regenerateVariantMember> {
  const groupId = requiredPromoLineageText(input.groupId);
  const memberId = requiredPromoLineageText(input.memberId);
  const member = promoHookVariantMemberInput(input, input.member);
  if (!groupId || !memberId || !member) {
    return domainFailure("invalid_input", "promo hook regeneration lineage is incomplete");
  }
  return regenerateVariantMember(input.db, input.context, groupId, memberId, member);
}

/** 晋级入参：在替换成员的基础上加政策版本、源指纹与评审决定。 */
export interface PromotePromoHookVariantInput extends PromoHookVariantLineageScope {
  groupId: string;
  memberId: string;
  policyVersion: string;
  sourceFingerprint: string;
  workflowTargetObjectIds?: string[];
  decision: PromoteVariantMemberInput;
}

/**
 * 晋级刻意做成两步适配：先通过组所有者解析成员，再要求一份当前有效的交付断言通过，然后才由
 * 组所有者记录评审决定。这样过期的通过证据不会在后续批次或画幅/语言扇出中变成赢家。
 *
 * 断言强制自动通过（不允许人工放行）；断言不通过或抛 `DeliveryGateAssertionError` 都返回
 * `invalid_transition`，其他异常照常抛出。
 */
export function promotePromoHookVariant(
  input: PromotePromoHookVariantInput,
): ReturnType<typeof promoteVariantMember> {
  const groupId = requiredPromoLineageText(input.groupId);
  const memberId = requiredPromoLineageText(input.memberId);
  const policyVersion = requiredPromoLineageText(input.policyVersion);
  const sourceFingerprint = requiredPromoLineageText(input.sourceFingerprint);
  if (!groupId || !memberId || !policyVersion || !sourceFingerprint) {
    return domainFailure("invalid_input", "promo hook variant promotion is incomplete");
  }
  const comparison = readVariantComparison(input.db, input.context, groupId);
  if (!comparison.ok) return comparison;
  const member = comparison.value.members.find((candidate) => candidate.id === memberId);
  if (!member) return domainFailure("not_found", "Promo hook variant member not found");

  try {
    const assertion = assertProjectDeliveryGate(input.db, input.context, {
      target: "delivery_variant",
      candidateKind: member.candidateKind,
      candidateId: member.candidateId,
      policyVersion,
      sourceFingerprint,
      workflowTargetObjectIds: input.workflowTargetObjectIds,
      // 变体晋级要的是当前有效的自动通过，不允许人工放行。
      allowManualApproval: false,
    });
    if (!assertion.allowed) {
      return domainFailure(
        "invalid_transition",
        "Current delivery gate pass is required for promotion",
      );
    }
  } catch (reason) {
    if (reason instanceof DeliveryGateAssertionError) {
      return domainFailure(
        "invalid_transition",
        "Current delivery gate pass is required for promotion",
        { details: reason.evaluation.reasons },
      );
    }
    throw reason;
  }
  return promoteVariantMember(input.db, input.context, groupId, memberId, input.decision);
}

/** 为每个 hook 生成一条确定的「hook + 共享 body」合成计划，含 ffmpeg 参数。 */
export function buildPromoHookSwapPlan(input: {
  bodyPath: string;
  hooks: readonly {
    id: string;
    path: string;
    tags: Readonly<Record<string, string>>;
  }[];
  outputPathFor: (hook: { id: string; path: string }) => string;
}): PromoHookSwapPlanItem[] {
  if (!input.bodyPath.trim()) throw new Error("promo_body_path_required");
  if (input.hooks.length === 0) throw new Error("promo_hook_count_required");
  if (input.hooks.length > PROMO_MAX_HOOKS) throw new Error("promo_hook_count_exceeded");
  const ids = input.hooks.map((hook) => hook.id);
  if (ids.some((id) => !id.trim())) throw new Error("promo_hook_id_required");
  if (new Set(ids).size !== ids.length) throw new Error("promo_hook_id_duplicate");

  return input.hooks.map((hook) => {
    if (!hook.path.trim()) throw new Error(`promo_hook_path_required:${hook.id}`);
    const outputPath = input.outputPathFor(hook);
    if (!outputPath.trim()) throw new Error(`promo_hook_output_path_required:${hook.id}`);
    return {
      hookId: hook.id,
      hookPath: hook.path,
      bodyPath: input.bodyPath,
      outputPath,
      tags: { ...hook.tags },
      ffmpegArgs: buildPromoHookSwapFfmpegArgs({
        hookPath: hook.path,
        bodyPath: input.bodyPath,
        outputPath,
      }),
    };
  });
}

/**
 * 两相批次的阶段划分与顺序。
 *
 * 相 1 是文本与视觉准备（读图、特征卡、配方、脚本、提示词），相 2 是视频与成片（首帧、AI 视频、合成、
 * 叠加、交付门）。顺序即执行顺序，相 2 必须等相 1 全批完成。
 */
export const PROMO_BATCH_PHASE_STAGES = {
  phase1: ["read_image", "feature_card", "recipe", "script", "prompt"],
  phase2: ["first_frame", "ai_video", "composite", "overlay", "delivery_gate"],
} as const;

/** 相位名，取值 `phase1`/`phase2`。 */
export type PromoBatchPhase = keyof typeof PROMO_BATCH_PHASE_STAGES;
/** 两相阶段名的并集；每个阶段在 `PROMO_BATCH_STAGE_TASKS` 里对应一种任务。 */
export type PromoBatchStage =
  | (typeof PROMO_BATCH_PHASE_STAGES.phase1)[number]
  | (typeof PROMO_BATCH_PHASE_STAGES.phase2)[number];
/** 批次推进状态：`idle` → 相位 → `barrier` → 下一相位 → `done`。 */
export type PromoBatchRunPhase = "idle" | PromoBatchPhase | "barrier" | "done";
/** 任务跑在哪里：本地端点（受租约串行）或远端。 */
export type PromoBatchTaskProvider = "local" | "remote";
/** 两相批次可以排的任务类型。 */
export type PromoBatchTaskType =
  | "asset_extraction"
  | "asset_feature_extraction"
  | "creative_document_generation"
  | "prompt_generation"
  | "storyboard_image_generation"
  | "video_generation"
  | "video_composite"
  | "delivery_gate_check";

interface PromoBatchStageTaskPlan {
  type: PromoBatchTaskType;
  target: string;
}

const PROMO_BATCH_STAGE_TASKS: Record<PromoBatchStage, PromoBatchStageTaskPlan> = {
  read_image: { type: "asset_extraction", target: "source_image" },
  feature_card: { type: "asset_feature_extraction", target: "feature_card" },
  recipe: { type: "creative_document_generation", target: "clip_recipe" },
  script: { type: "creative_document_generation", target: "clip_script" },
  prompt: { type: "prompt_generation", target: "video_prompt" },
  first_frame: { type: "storyboard_image_generation", target: "first_frame" },
  ai_video: { type: "video_generation", target: "ai_video" },
  composite: { type: "video_composite", target: "composite" },
  overlay: { type: "video_composite", target: "overlay" },
  delivery_gate: { type: "delivery_gate_check", target: "delivery_gate" },
};

/** 参与批次的片段；带剧集的片段在开跑前与生成视频前两次过连续性准入。 */
export interface PromoBatchClipInput {
  clipId: string;
  /** 带剧集 id 才做连续性准入；不带表示这个片段不绑剧集。 */
  episodeId?: string;
  /** 该片段的连续性确认；缺省时回落到批次级 `confirmed`。 */
  confirmed?: boolean;
}

/** 一条批次任务的描述；描述里不含跑在哪，绑定结果在 `PromoBatchTask` 上。 */
export interface PromoBatchTaskDescriptor {
  clipId: string;
  phase: PromoBatchPhase;
  stage: PromoBatchStage;
  type: PromoBatchTaskType;
  /** 阶段目标名，写进任务 payload，供 worker 与 UI 取值。 */
  target: string;
}

/** 调用方给一条任务定的执行位置。 */
export interface PromoBatchTaskBinding {
  /** `local` 走本地端点租约串行，`remote` 直接跑。 */
  provider: PromoBatchTaskProvider;
  /** 只有 `local` 能带端点；`remote` 带端点视为调用错误。 */
  endpoint?: LocalEndpointKind;
}

/** 实际执行的任务：描述加已解析的执行位置（远端时 `endpoint` 为 null）。 */
export interface PromoBatchTask extends PromoBatchTaskDescriptor {
  provider: PromoBatchTaskProvider;
  endpoint: LocalEndpointKind | null;
}

/** 片段状态：`blocked` 只在明确失败时写入，其余收尾为 `completed`。 */
export type PromoBatchClipStatus = "pending" | "running" | "completed" | "blocked";

/** 片段级状态：两相各一个状态，重试次数与卡住原因按相累计。 */
export interface PromoBatchClipState {
  phase1: PromoBatchClipStatus;
  phase2: PromoBatchClipStatus;
  /** 该片段在本相里已消耗的重试次数；跨相不清零，但每次进入新阶段会重新计。 */
  retryCount: number;
  blockedReason?: string;
}

/** 批次运行状态：当前相位与逐片段状态。 */
export interface PromoBatchPipelineState {
  phase: PromoBatchRunPhase;
  clips: Record<string, PromoBatchClipState>;
}

/** 跑完的批次结果：相位固定为 `done`，带全部已执行任务与终态。 */
export interface PromoBatchPipelineResult extends PromoBatchPipelineState {
  phase: "done";
  tasks: readonly PromoBatchTask[];
  terminalState: PromoBatchTerminalState;
}

/** 两相批次的对外接口：读状态与已执行任务，`run()` 幂等。 */
export interface PromoBatchPipeline {
  readonly state: PromoBatchPipelineState;
  readonly tasks: readonly PromoBatchTask[];
  run(): Promise<PromoBatchPipelineResult>;
}

/** 批次失败原因归一：异常的 message 优先，没有就用字符串本身，都没有才回落到通用 code。 */
function promoBatchReason(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason;
  return "promo_batch_task_failed";
}

/** 取某相的有序阶段名；断言只用于把常量元组的只读类型放宽给遍历。 */
function promoBatchStagesFor(phase: PromoBatchPhase): readonly PromoBatchStage[] {
  return PROMO_BATCH_PHASE_STAGES[phase] as readonly PromoBatchStage[];
}

/**
 * 组装一条批次任务描述，并由调用方给的策略决定跑在哪里。
 *
 * 本地端点必须给出 `endpoint`，远端则不能给——这两个约束在这里就挡住，避免跑到执行阶段才发现。
 */
function promoBatchTask(
  clipId: string,
  phase: PromoBatchPhase,
  stage: PromoBatchStage,
  providerFor: (task: PromoBatchTaskDescriptor) => PromoBatchTaskBinding,
): PromoBatchTask {
  const plan = PROMO_BATCH_STAGE_TASKS[stage];
  const descriptor = { clipId, phase, stage, type: plan.type, target: plan.target };
  const binding = providerFor(descriptor);
  if (binding.provider === "local" && !binding.endpoint) {
    throw new Error("promo_batch_local_endpoint_required");
  }
  if (binding.provider === "remote" && binding.endpoint) {
    throw new Error("promo_batch_remote_endpoint_invalid");
  }
  return {
    ...descriptor,
    provider: binding.provider,
    endpoint: binding.endpoint ?? null,
  };
}

/**
 * 取这一相要用的本地端点租约键。
 *
 * 一相里只能有一个本地端点；出现两个就抛 `promo_batch_phase_endpoint_conflict`——一次只能占一台
 * 本地机器，混用会互相抢资源。全是远端时返回 null，调用方直接跑，不取租约。
 */
function promoBatchEndpoint(tasks: readonly PromoBatchTask[]): LocalEndpointKind | null {
  const endpoints = new Set(
    tasks
      .filter((task) => task.provider === "local")
      .map((task) => task.endpoint)
      .filter((endpoint): endpoint is LocalEndpointKind => endpoint !== null),
  );
  if (endpoints.size > 1) throw new Error("promo_batch_phase_endpoint_conflict");
  return [...endpoints][0] ?? null;
}

/**
 * 两相串行跑完整批。
 *
 * 执行器刻意用注入的方式：任务中心与 provider worker 仍是执行所有者，本模块只负责相位屏障与
 * blocked 片段的准入规则。跑之前先校验片段列表非空且不重复；`providerFor` 缺省全部走远端。
 * `run()` 幂等：同一个批次只跑一次，重复调用拿到同一个 promise。
 * 部分失败不阻塞其他片段：某个片段失败会停掉它自己的后续阶段，其他片段照常跑完。
 */
export function createPromoBatchPipeline(input: {
  clips: readonly PromoBatchClipInput[];
  projectId?: string;
  continuityDb?: MarkArtLandDb;
  confirmed?: boolean;
  providerFor?: (task: PromoBatchTaskDescriptor) => PromoBatchTaskBinding;
  runTask: (task: PromoBatchTask) => Promise<void> | void;
  maxRetries?: number;
  leaseOptions?: LocalEndpointLeaseOptions;
}): PromoBatchPipeline {
  const clipIds = input.clips.map((clip) => clip.clipId.trim());
  if (clipIds.length === 0 || clipIds.some((clipId) => !clipId)) {
    throw new Error("promo_batch_clips_required");
  }
  if (new Set(clipIds).size !== clipIds.length) throw new Error("promo_batch_clip_duplicate");

  const maxRetries = Number.isFinite(input.maxRetries)
    ? Math.max(0, Math.floor(input.maxRetries ?? 2))
    : 2;
  const providerFor = input.providerFor ?? (() => ({ provider: "remote" as const }));
  const state: PromoBatchPipelineState = {
    phase: "idle",
    clips: Object.fromEntries(
      clipIds.map((clipId) => [
        clipId,
        { phase1: "pending" as const, phase2: "pending" as const, retryCount: 0 },
      ]),
    ),
  };
  const tasks: PromoBatchTask[] = [];
  const clipsById = new Map(input.clips.map((clip) => [clip.clipId.trim(), clip]));
  let runPromise: Promise<PromoBatchPipelineResult> | null = null;
  const clipState = (clipId: string): PromoBatchClipState => {
    const clip = state.clips[clipId];
    if (!clip) throw new Error(`promo_batch_clip_state_missing:${clipId}`);
    return clip;
  };

  /** 片段级连续性准入：不带剧集直接放行；缺连续性库或项目 id 视为不可用。 */
  const admitClip = (clipId: string): string | null => {
    const clip = clipsById.get(clipId);
    const episodeId = clip?.episodeId?.trim();
    if (!episodeId) return null;
    if (!input.continuityDb || !input.projectId?.trim()) return "continuity_unavailable";
    return continuityDenial(input.projectId, {
      db: input.continuityDb,
      episodeId,
      confirmed: clip?.confirmed ?? input.confirmed,
    });
  };

  /**
   * 跑一个相位：先按片段展开有序任务清单，同片段内串行，失败后跳过该片段剩余阶段。
   *
   * 这一相只要有本地任务，就整相在本地端点租约里跑；租约在进入下一相时失效（`promoClipPipeline.test.ts`
   * 覆盖「相内持锁、跨相释放」的行为）。瞬时失败按 `maxRetries` 原地重试，确定性失败立即放弃该片段。
   * 收尾时把仍是 running 的片段记为 completed——只有被显式标 blocked 的才算失败。
   */
  const runPhase = async (phase: PromoBatchPhase, eligibleClipIds: readonly string[]) => {
    const phaseTasks: Array<{ task: PromoBatchTask; clipId: string }> = [];
    for (const clipId of eligibleClipIds) {
      for (const stage of promoBatchStagesFor(phase)) {
        phaseTasks.push({ task: promoBatchTask(clipId, phase, stage, providerFor), clipId });
      }
    }

    const execute = async () => {
      // 进到新片段就重置「本片段是否还顺」的标记；相内按片段分组遍历，片段之间不混合。
      let currentClipId: string | null = null;
      let currentClipSucceeded = true;
      for (const entry of phaseTasks) {
        if (currentClipId !== entry.clipId) {
          currentClipId = entry.clipId;
          currentClipSucceeded = true;
          clipState(currentClipId)[phase] = "running";
        }
        if (!currentClipSucceeded) continue;

        // 相 2 生成视频前再查一次连续性：相 1 可能跑了很久，期间剧集连续性可能已经失效。
        if (entry.task.phase === "phase2" && entry.task.stage === "ai_video") {
          const denial = admitClip(entry.clipId);
          if (denial) {
            currentClipSucceeded = false;
            const deniedClip = clipState(entry.clipId);
            deniedClip.phase2 = "blocked";
            deniedClip.blockedReason = denial;
            continue;
          }
        }

        tasks.push(entry.task);
        // 瞬时失败原地重试当前任务，超过额度或确定性失败才把片段标 blocked。
        try {
          let attempt = 0;
          for (;;) {
            try {
              await input.runTask(entry.task);
              break;
            } catch (reason) {
              if (classifyPromoClipFailure(reason) !== "transient" || attempt >= maxRetries) {
                throw reason;
              }
              attempt += 1;
              clipState(entry.clipId).retryCount = attempt;
            }
          }
        } catch (reason) {
          currentClipSucceeded = false;
          const failedClip = clipState(entry.clipId);
          failedClip[phase] = "blocked";
          failedClip.blockedReason = promoBatchReason(reason);
          if (phase === "phase1") failedClip.phase2 = "blocked";
        }
      }
    };

    const endpoint = promoBatchEndpoint(phaseTasks.map((entry) => entry.task));
    if (endpoint) {
      await localEndpointLease.run(endpoint, execute, input.leaseOptions);
    } else {
      await execute();
    }

    for (const clipId of eligibleClipIds) {
      const clip = clipState(clipId);
      if (clip[phase] === "running") {
        clip[phase] = "completed";
      }
    }
  };

  const runInternal = async (): Promise<PromoBatchPipelineResult> => {
    // 开跑前的整批预检：不合格的片段两相都标 blocked，连相 1 都不进。
    for (const clipId of clipIds) {
      const denial = admitClip(clipId);
      if (!denial) continue;
      const deniedClip = clipState(clipId);
      deniedClip.phase1 = "blocked";
      deniedClip.phase2 = "blocked";
      deniedClip.blockedReason = denial;
    }
    state.phase = "phase1";
    await runPhase(
      "phase1",
      clipIds.filter((clipId) => clipState(clipId).phase1 !== "blocked"),
    );

    state.phase = "barrier";
    // 屏障规则：只有相 1 完成的片段进相 2；被卡的片段直接留在相 1 的 blocked。
    const phase2ClipIds = clipIds.filter((clipId) => clipState(clipId).phase1 === "completed");
    state.phase = "phase2";
    await runPhase("phase2", phase2ClipIds);

    state.phase = "done";
    // 只要有片段在任何一相被卡，整批就是「带失败完成」，不掩盖部分失败。
    const terminalState = Object.values(state.clips).some(
      (clip) => clip.phase1 === "blocked" || clip.phase2 === "blocked",
    )
      ? "completed_with_failures"
      : "completed";
    return { phase: "done", clips: state.clips, tasks, terminalState };
  };

  return {
    state,
    tasks,
    run: () => {
      // 同一个批次只跑一次：并发或重复调用都复用首次的 promise。
      runPromise ??= runInternal();
      return runPromise;
    },
  };
}
