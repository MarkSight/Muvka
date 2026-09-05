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

export const PROMO_DELIVERY_ASPECTS = ["16:9", "9:16"] as const;
export const PROMO_DELIVERY_LOCALES = ["zh", "en"] as const;

/** D-063 stages. `briefed` is the entry state; `done` and `blocked` are terminal. */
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

export type PromoClipStage = (typeof PROMO_CLIP_STAGES)[number];
type PromoClipWorkStage = Exclude<PromoClipStage, "briefed" | "done" | "blocked">;

/**
 * These are the only task types the clip owner may enqueue. They are all
 * registered in `registerWorkers`; scenario-specific disabled types are not
 * present in this map and therefore cannot become reachable through this
 * state machine.
 */
export type PromoClipWorkerTaskType =
  | "creative_document_generation"
  | "storyboard_image_generation"
  | "prompt_generation"
  | "video_generation";

export interface PromoClipPipelineState {
  projectId: string;
  clipId: string;
  stage: PromoClipStage;
  activeTaskId: string | null;
  /** Attempts already consumed by the current task-center task. */
  retryCount: number;
  /** Batch snapshot; never read from mutable global settings while running. */
  maxRetries: number;
  blockedReason?: string;
}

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

export interface PromoClipTaskCreationInput {
  projectId: string;
  /** Batch ownership is orchestration metadata, not part of task identity. */
  batchId: string;
  clipId: string;
  scriptEpisodeId: string;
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

export interface PromoContinuityContext {
  db: MarkArtLandDb;
  episodeId: string;
  confirmed?: boolean;
}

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

export const PROMO_CLIP_SERIAL_KIND = "promo_clip_target";

/** Stable target identity shared by every batch selecting the same media output. */
export function promoClipTargetId(
  input: Pick<PromoClipTaskCreationInput, "scriptEpisodeId" | "aspectRatio" | "storyboardRowId">,
): string {
  return `${input.scriptEpisodeId}:${input.aspectRatio}:${input.storyboardRowId}`;
}

export interface PromoClipCreatedTask {
  id: string;
  stage: PromoClipWorkStage;
  type: PromoClipWorkerTaskType;
}

export interface PromoClipPipeline {
  readonly state: PromoClipPipelineState;
  readonly tasks: readonly PromoClipCreatedTask[];
  start(): PromoClipPipelineState;
  onTaskSucceeded(taskId: string): PromoClipPipelineState;
  onTaskFailed(taskId: string, reason: unknown): PromoClipPipelineState;
}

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
 * Failure classification deliberately follows the task center's existing
 * retry contract. An explicit `retry.retry` directive wins; otherwise the
 * known transport and deterministic codes/statuses are recognized without
 * inventing a second error-code vocabulary.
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

  // The task center retries ordinary worker errors by default. Preserve that
  // established behavior for an error with no explicit deterministic marker.
  return "transient";
}

export interface PromoClipRetriedTask {
  id: string;
  retryCount: number;
  maxRetries: number;
  state: "pending" | "running";
}

export type PromoBatchTerminalState = "completed" | "completed_with_failures";

/** Aggregate clip terminal states without creating a second per-item store. */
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
  relatedObjectKind: string;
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
 * Adapter at the pipeline's task-creation boundary. The TaskCenter remains the
 * sole owner of duplicate suppression and scheduling; batchId is deliberately
 * not included in the equivalence payload, so two batches share one task row.
 * The target tuple is encoded into the related object consumed by the existing
 * schedulerPolicy serial-key adapter.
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

function nextPromoClipStage(stage: PromoClipWorkStage): PromoClipStage {
  const index = PROMO_CLIP_STAGE_ORDER.indexOf(stage);
  return PROMO_CLIP_STAGE_ORDER[index + 1] ?? "done";
}

function errorReason(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason;
  return "promo_clip_task_failed";
}

/**
 * Single owner for the D-063 clip-stage transitions. The caller supplies the
 * task-center adapter so this module never duplicates worker registration or
 * bypasses the task center. A task-success event is the only way to enqueue
 * the following stage; stale/duplicate events are idempotent no-ops.
 */
export function createPromoClipPipeline(input: {
  projectId: string;
  clipId: string;
  brief: unknown;
  createTask: (task: PromoClipTaskInput) => { id: string };
  maxRetries?: number;
  /** Delegates the actual retry transition to TaskCenter.retry. */
  retryTask?: (taskId: string) => PromoClipRetriedTask | null;
  /** Episode-linked callers recheck the same admission owner at start and video enqueue. */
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

  const block = (reason: unknown): PromoClipPipelineState => {
    state.stage = "blocked";
    state.activeTaskId = null;
    state.blockedReason = errorReason(reason);
    return state;
  };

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
      if (state.stage === "blocked" || state.stage === "done" || state.activeTaskId !== taskId) {
        return state;
      }
      const active = tasks.find((task) => task.id === taskId);
      if (!active) return state;
      state.activeTaskId = null;
      state.retryCount = 0;
      const nextStage = nextPromoClipStage(active.stage);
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
      if (state.stage === "blocked" || state.stage === "done" || state.activeTaskId !== taskId) {
        return state;
      }
      if (classifyPromoClipFailure(reason) === "deterministic") return block(reason);
      if (state.retryCount >= state.maxRetries || !input.retryTask) return block(reason);

      try {
        const retried = input.retryTask(taskId);
        const nextRetryCount = state.retryCount + 1;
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

export type PromoDeliveryAspect = (typeof PROMO_DELIVERY_ASPECTS)[number];
export type PromoDeliveryLocale = (typeof PROMO_DELIVERY_LOCALES)[number];

export interface PromoVideoGenerationTaskPlan {
  type: "video_generation";
  taskKey: string;
  clipId: string;
  aspect: PromoDeliveryAspect;
}

export interface PromoCompositeTaskPlan {
  type: "video_composite";
  taskKey: string;
  clipId: string;
  aspect: PromoDeliveryAspect;
  locale: PromoDeliveryLocale;
  sourceVideoTaskKey: string;
}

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

export interface PromoLocaleVariant {
  clipId: string;
  aspect: PromoDeliveryAspect;
  locale: PromoDeliveryLocale;
  videoBytes: Uint8Array;
  audioBytes: Uint8Array;
  overlayText: string;
}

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

export const PROMO_MAX_HOOKS = 5;

export interface PromoHookVariant {
  id: string;
  bytes: Uint8Array;
  tags: Readonly<Record<string, string>>;
}

export interface PromoHookSwapState {
  bodyBytes: Uint8Array;
  hooks: readonly PromoHookVariant[];
}

function assertPromoHookId(id: string): void {
  if (!id.trim()) throw new Error("promo_hook_id_required");
}

function assertPromoHookBytes(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error("promo_hook_bytes_required");
  }
}

function assertPromoHookCount(hooks: readonly PromoHookVariant[]): void {
  if (hooks.length === 0) throw new Error("promo_hook_count_required");
  if (hooks.length > PROMO_MAX_HOOKS) throw new Error("promo_hook_count_exceeded");
  const ids = hooks.map((hook) => hook.id);
  if (ids.some((id) => !id.trim())) throw new Error("promo_hook_id_required");
  if (new Set(ids).size !== ids.length) throw new Error("promo_hook_id_duplicate");
}

/** Creates one independently generated hook; the body is intentionally absent. */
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

/** Keeps one body segment shared while registering a bounded set of hook units. */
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

/** Regenerates exactly one hook and preserves the body and every other hook object. */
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

/** Adds attribution tags to exactly one hook without changing its media bytes. */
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

export interface PromoHookSwapPlanItem {
  hookId: string;
  hookPath: string;
  bodyPath: string;
  outputPath: string;
  tags: Readonly<Record<string, string>>;
  ffmpegArgs: string[];
}

const PROMO_DELIVERY_DIMENSIONS = new Set(["aspect", "aspect_ratio", "locale", "language"]);

export interface PromoHookVariantLineageMember {
  /** Must identify one hook in the shared-body swap state. */
  hookId: string;
  /** The one intentional experiment value; aspect and locale are never valid axes. */
  axisValue: string;
  creativeTags: CreativeTags;
  taskId?: string | null;
  gateRunId?: string | null;
  outcome?: Record<string, unknown> | null;
}

export interface PromoHookVariantLineageScope {
  db: MarkArtLandDb;
  context: OperationContext;
  batchId: string;
  clipId: string;
  /** Stable identity of the body reused by every hook. Its bytes stay in `hookSwap`. */
  sharedBodyId: string;
  hookSwap: PromoHookSwapState;
  aspectRatio: PromoDeliveryAspect;
  locale: PromoDeliveryLocale;
}

export interface CreatePromoHookVariantGroupInput extends PromoHookVariantLineageScope {
  groupKey: string;
  axis: string;
  baseline: PromoHookVariantLineageMember;
}

export interface AddPromoHookVariantMemberInput extends PromoHookVariantLineageScope {
  groupId: string;
  member: PromoHookVariantLineageMember;
}

export interface RegeneratePromoHookVariantMemberInput extends AddPromoHookVariantMemberInput {
  memberId: string;
}

function requiredPromoLineageText(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

function isPromoDeliveryDimension(axis: string): boolean {
  return PROMO_DELIVERY_DIMENSIONS.has(axis.trim().toLowerCase());
}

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
 * Creates the durable baseline for a hook experiment without treating the
 * native aspect/locale delivery fan-out as an experiment dimension. The swap
 * state supplies one shared body and bounds membership to its existing hooks.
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

/** Adds one existing hook to a shared-body lineage while preserving native delivery dimensions. */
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
 * Replaces exactly one non-baseline hook member. The aggregate command marks
 * only that predecessor superseded; shared body, baseline and sibling hooks
 * remain untouched.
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

export interface PromotePromoHookVariantInput extends PromoHookVariantLineageScope {
  groupId: string;
  memberId: string;
  policyVersion: string;
  sourceFingerprint: string;
  workflowTargetObjectIds?: string[];
  decision: PromoteVariantMemberInput;
}

/**
 * Promotion is deliberately a two-step adapter: resolve the member through
 * the group owner, then require a current passing delivery assertion before
 * that owner records the reviewer decision. This prevents stale pass evidence
 * from becoming a winner during a later batch or locale/aspect fan-out.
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
      // Variant promotion requires an automated current pass, never a manual bypass.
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

/** Builds one deterministic hook + shared-body composition for each hook unit. */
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

export const PROMO_BATCH_PHASE_STAGES = {
  phase1: ["read_image", "feature_card", "recipe", "script", "prompt"],
  phase2: ["first_frame", "ai_video", "composite", "overlay", "delivery_gate"],
} as const;

export type PromoBatchPhase = keyof typeof PROMO_BATCH_PHASE_STAGES;
export type PromoBatchStage =
  | (typeof PROMO_BATCH_PHASE_STAGES.phase1)[number]
  | (typeof PROMO_BATCH_PHASE_STAGES.phase2)[number];
export type PromoBatchRunPhase = "idle" | PromoBatchPhase | "barrier" | "done";
export type PromoBatchTaskProvider = "local" | "remote";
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

export interface PromoBatchClipInput {
  clipId: string;
  episodeId?: string;
  confirmed?: boolean;
}

export interface PromoBatchTaskDescriptor {
  clipId: string;
  phase: PromoBatchPhase;
  stage: PromoBatchStage;
  type: PromoBatchTaskType;
  target: string;
}

export interface PromoBatchTaskBinding {
  provider: PromoBatchTaskProvider;
  endpoint?: LocalEndpointKind;
}

export interface PromoBatchTask extends PromoBatchTaskDescriptor {
  provider: PromoBatchTaskProvider;
  endpoint: LocalEndpointKind | null;
}

export type PromoBatchClipStatus = "pending" | "running" | "completed" | "blocked";

export interface PromoBatchClipState {
  phase1: PromoBatchClipStatus;
  phase2: PromoBatchClipStatus;
  retryCount: number;
  blockedReason?: string;
}

export interface PromoBatchPipelineState {
  phase: PromoBatchRunPhase;
  clips: Record<string, PromoBatchClipState>;
}

export interface PromoBatchPipelineResult extends PromoBatchPipelineState {
  phase: "done";
  tasks: readonly PromoBatchTask[];
  terminalState: PromoBatchTerminalState;
}

export interface PromoBatchPipeline {
  readonly state: PromoBatchPipelineState;
  readonly tasks: readonly PromoBatchTask[];
  run(): Promise<PromoBatchPipelineResult>;
}

function promoBatchReason(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  if (typeof reason === "string" && reason.trim()) return reason;
  return "promo_batch_task_failed";
}

function promoBatchStagesFor(phase: PromoBatchPhase): readonly PromoBatchStage[] {
  return PROMO_BATCH_PHASE_STAGES[phase] as readonly PromoBatchStage[];
}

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
 * Run a complete batch in two serial phases. The executor is intentionally
 * injected: the task center/provider worker remains the execution owner while
 * this module owns the batch barrier and blocked-clip admission rule.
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

  const runPhase = async (phase: PromoBatchPhase, eligibleClipIds: readonly string[]) => {
    const phaseTasks: Array<{ task: PromoBatchTask; clipId: string }> = [];
    for (const clipId of eligibleClipIds) {
      for (const stage of promoBatchStagesFor(phase)) {
        phaseTasks.push({ task: promoBatchTask(clipId, phase, stage, providerFor), clipId });
      }
    }

    const execute = async () => {
      let currentClipId: string | null = null;
      let currentClipSucceeded = true;
      for (const entry of phaseTasks) {
        if (currentClipId !== entry.clipId) {
          currentClipId = entry.clipId;
          currentClipSucceeded = true;
          clipState(currentClipId)[phase] = "running";
        }
        if (!currentClipSucceeded) continue;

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
    const phase2ClipIds = clipIds.filter((clipId) => clipState(clipId).phase1 === "completed");
    state.phase = "phase2";
    await runPhase("phase2", phase2ClipIds);

    state.phase = "done";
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
      runPromise ??= runInternal();
      return runPromise;
    },
  };
}
