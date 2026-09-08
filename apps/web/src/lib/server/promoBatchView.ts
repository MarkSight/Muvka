import {
  type MarkArtLandDb,
  and,
  eq,
  promoBatchRuns,
  scriptEpisodes,
  tasks,
} from "@markartland/db";
import {
  PROMO_BATCH_PHASE_STAGES,
  PROMO_CLIP_STAGES,
  type PromoClipStage,
} from "./promoClipPipeline";

const TERMINAL_OR_ENTRY_STAGES = new Set<PromoClipStage>(["briefed", "done", "blocked"]);
const DETERMINISTIC_FAILURE =
  /model_not_configured|dependency_missing|missing_dependency|invalid_input|unauthorized|forbidden|authentication|auth_failed|invalid_credentials|quota_exceeded|insufficient_quota/i;

export type PromoBatchStage = Exclude<PromoClipStage, "briefed" | "done" | "blocked">;

/** The six task-backed cells in the batch table, in pipeline order. */
export const PROMO_BATCH_STAGES: readonly PromoBatchStage[] = PROMO_CLIP_STAGES.filter(
  (stage): stage is PromoBatchStage => !TERMINAL_OR_ENTRY_STAGES.has(stage),
);

export interface PromoBatchStageView {
  state: string;
  taskId: string | null;
  failureReason: string | null;
  retryCount: number;
  maxRetries: number;
  createdAt: number | null;
}

export interface PromoBatchClipView {
  clipId: string;
  scriptEpisodeId: string | null;
  stages: Record<PromoBatchStage, PromoBatchStageView>;
}

/** E-05: quality task status displayed in the batch view. */
export type EvidenceTaskStatus = "pending" | "running" | "pass" | "fail" | "uncertain";

export interface PromoBatchView {
  batch: typeof promoBatchRuns.$inferSelect;
  clips: PromoBatchClipView[];
  /** The production run this batch is bound to, if any (E-05 new-style). */
  productionRunId: string | null;
}

export type LoopReconciliationState = "succeeded" | "blocked" | "running";

export interface LoopReconciliationItem {
  clipId: string;
  state: LoopReconciliationState;
  blockedReason: string | null;
  deliveryGate: "pass" | "pending" | "failed";
  /** E-05: real quality evidence status for new-style batches; null for legacy. */
  evidenceStatus: EvidenceTaskStatus | null;
  featureCardConfidence: "high" | "medium" | "low" | null;
  tagVector: Record<string, unknown> | null;
}

export interface LoopReconciliation {
  batchId: string;
  planned: number;
  succeeded: number;
  blocked: {
    total: number;
    byReason: Record<string, number>;
  };
  running: number;
  passedGate: number;
  lowConfidenceFeatureCards: number;
  syntheticGameplayProofRatio: number;
  variantAxis: string | null;
  seed: string | null;
  phaseProgress: LoopReconciliationPhaseProgress;
  items: LoopReconciliationItem[];
}

export type LoopReconciliationPhase = keyof typeof PROMO_BATCH_PHASE_STAGES;
export type LoopReconciliationPhaseState =
  | "pending"
  | "running"
  | "blocked"
  | "completed"
  | "waiting";

export interface LoopReconciliationPhaseSummary {
  phase: LoopReconciliationPhase;
  label: string;
  stages: readonly string[];
  completed: number;
  total: number;
  blocked: number;
  percent: number;
  state: LoopReconciliationPhaseState;
}

export interface LoopReconciliationPhaseProgress {
  phase1: LoopReconciliationPhaseSummary;
  phase2: LoopReconciliationPhaseSummary;
  barrier: "locked" | "open" | "complete";
}

type TaskRow = typeof tasks.$inferSelect;

interface LegacyBatchMember {
  clipId: string;
  scriptEpisodeId: string;
  episode: number;
  createdAt: number;
}

interface ClipAccumulator {
  clipId: string;
  scriptEpisodeId: string | null;
  episode: number | null;
  createdAt: number;
  taskByStage: Map<PromoBatchStage, TaskRow>;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const result = value.trim();
  return result.length > 0 ? result : null;
}

function legacyBatchMember(episode: typeof scriptEpisodes.$inferSelect, batchId: string) {
  const structured = record(episode.structured);
  const clipBrief = record(structured?.clipBrief);
  if (nonEmptyString(clipBrief?.batchId) !== batchId) return null;

  return {
    clipId: nonEmptyString(clipBrief?.id) ?? episode.id,
    scriptEpisodeId: episode.id,
    episode: episode.episode,
    createdAt: episode.createdAt,
  } satisfies LegacyBatchMember;
}

function taskStage(task: TaskRow): PromoBatchStage | null {
  const stage = nonEmptyString(record(task.payload)?.stage);
  return stage && PROMO_BATCH_STAGES.includes(stage as PromoBatchStage)
    ? (stage as PromoBatchStage)
    : null;
}

function taskBatchId(task: TaskRow): string | null {
  return nonEmptyString(record(task.payload)?.batchId);
}

function taskClipId(task: TaskRow): string | null {
  return nonEmptyString(record(task.payload)?.clipId);
}

function taskScriptEpisodeId(task: TaskRow): string | null {
  return nonEmptyString(record(task.payload)?.scriptEpisodeId);
}

function isNewerTask(candidate: TaskRow, current: TaskRow): boolean {
  if (candidate.createdAt !== current.createdAt) return candidate.createdAt > current.createdAt;
  return candidate.id > current.id;
}

function stageState(task: TaskRow): string {
  return task.state === "failed" &&
    task.failureReason &&
    DETERMINISTIC_FAILURE.test(task.failureReason)
    ? "blocked"
    : task.state;
}

function emptyStage(): PromoBatchStageView {
  return {
    state: "pending",
    taskId: null,
    failureReason: null,
    retryCount: 0,
    maxRetries: 0,
    createdAt: null,
  };
}

function stagesFor(clip: ClipAccumulator): Record<PromoBatchStage, PromoBatchStageView> {
  const stages = {} as Record<PromoBatchStage, PromoBatchStageView>;
  for (const stage of PROMO_BATCH_STAGES) {
    const task = clip.taskByStage.get(stage);
    stages[stage] = task
      ? {
          state: stageState(task),
          taskId: task.id,
          failureReason: task.failureReason,
          retryCount: task.retryCount,
          maxRetries: task.maxRetries,
          createdAt: task.createdAt,
        }
      : emptyStage();
  }
  return stages;
}

/**
 * Read the batch snapshot and derive its clip/stage matrix from current rows.
 * This function is intentionally read-only and does not cache or persist the
 * derived matrix; deleting a task therefore makes that cell fall back to
 * `pending` on the next read.
 */
export function readPromoBatchView(
  db: MarkArtLandDb,
  projectId: string,
  batchId: string,
): PromoBatchView | null {
  const batch = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!batch) return null;

  const episodes = db
    .select()
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const legacyMembers = episodes
    .map((episode) => legacyBatchMember(episode, batchId))
    .filter((member): member is LegacyBatchMember => member !== null);
  const legacyByClipId = new Map(legacyMembers.map((member) => [member.clipId, member]));
  const legacyByEpisodeId = new Map(
    legacyMembers.map((member) => [member.scriptEpisodeId, member]),
  );
  const episodeById = new Map(episodes.map((episode) => [episode.id, episode]));
  const clips = new Map<string, ClipAccumulator>();

  for (const member of legacyMembers) {
    clips.set(member.clipId, {
      clipId: member.clipId,
      scriptEpisodeId: member.scriptEpisodeId,
      episode: member.episode,
      createdAt: member.createdAt,
      taskByStage: new Map(),
    });
  }

  const projectTasks = db.select().from(tasks).where(eq(tasks.projectId, projectId)).all();
  for (const task of projectTasks) {
    const explicitBatchId = taskBatchId(task);
    const clipId = taskClipId(task);
    const scriptEpisodeId = taskScriptEpisodeId(task);
    const linkedEpisode = scriptEpisodeId ? episodeById.get(scriptEpisodeId) : undefined;
    const legacyMember =
      (scriptEpisodeId && legacyByEpisodeId.get(scriptEpisodeId)) ||
      (clipId && legacyByClipId.get(clipId)) ||
      null;

    // A present batchId is authoritative. Legacy episode membership only
    // applies to rows written before tasks.payload.batchId existed.
    if (explicitBatchId && explicitBatchId !== batchId) continue;
    if (!explicitBatchId && !legacyMember) continue;

    const resolvedClipId = clipId ?? legacyMember?.clipId;
    if (!resolvedClipId) continue;
    const stage = taskStage(task);
    if (!stage) continue;

    const clip =
      clips.get(resolvedClipId) ??
      (() => {
        const created: ClipAccumulator = {
          clipId: resolvedClipId,
          scriptEpisodeId: scriptEpisodeId ?? null,
          episode: legacyMember?.episode ?? linkedEpisode?.episode ?? null,
          createdAt: linkedEpisode?.createdAt ?? task.createdAt,
          taskByStage: new Map(),
        };
        clips.set(resolvedClipId, created);
        return created;
      })();
    if (!clip.scriptEpisodeId) {
      clip.scriptEpisodeId = scriptEpisodeId ?? legacyMember?.scriptEpisodeId ?? null;
    }
    if (!clip.episode && legacyMember) clip.episode = legacyMember.episode;
    if (!clip.episode && linkedEpisode) clip.episode = linkedEpisode.episode;
    const currentTask = clip.taskByStage.get(stage);
    if (!currentTask || isNewerTask(task, currentTask)) {
      clip.taskByStage.set(stage, task);
    }
  }

  const orderedClips = [...clips.values()].sort((left, right) => {
    if (left.episode !== null && right.episode !== null && left.episode !== right.episode) {
      return left.episode - right.episode;
    }
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
    return left.clipId.localeCompare(right.clipId);
  });

  const batchParams = record(batch.params) ?? {};
  const productionRunId =
    typeof batchParams.productionRunId === "string" && batchParams.productionRunId.trim().length > 0
      ? batchParams.productionRunId.trim()
      : null;

  return {
    batch,
    productionRunId,
    clips: orderedClips.map((clip) => ({
      clipId: clip.clipId,
      scriptEpisodeId: clip.scriptEpisodeId,
      stages: stagesFor(clip),
    })),
  };
}

function firstRecord(...values: unknown[]): Record<string, unknown> | null {
  for (const value of values) {
    const candidate = record(value);
    if (candidate) return candidate;
  }
  return null;
}

function nestedPayloadRecords(payload: Record<string, unknown>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [payload];
  for (const key of ["result", "output", "metadata", "data"]) {
    const nested = record(payload[key]);
    if (nested) records.push(nested);
  }
  return records;
}

function taskStageName(task: TaskRow): string | null {
  const payload = record(task.payload);
  return nonEmptyString(payload?.stage) ?? nonEmptyString(payload?.target);
}

function taskFailureReason(task: TaskRow): string | null {
  const payload = record(task.payload);
  return (
    nonEmptyString(task.failureReason) ??
    nonEmptyString(payload?.blockedReason) ??
    (task.state === "cancelled" ? "cancelled" : null)
  );
}

function isRunningTask(task: TaskRow): boolean {
  return task.state === "pending" || task.state === "running";
}

function isSuccessfulTask(task: TaskRow): boolean {
  return task.state === "succeeded" || task.state === "completed" || task.state === "done";
}

function phaseLatestTasks(taskRows: readonly TaskRow[]): Map<string, TaskRow> {
  const latest = new Map<string, TaskRow>();
  for (const task of taskRows) {
    const payload = taskPayloadRecord(task);
    if (payload.pipeline !== "game_promo_clip") continue;
    const phase = payload.phase;
    const stage = payload.phaseStage ?? payload.stage;
    const clipId = typeof payload.clipId === "string" ? payload.clipId.trim() : "";
    if ((phase !== "phase1" && phase !== "phase2") || typeof stage !== "string" || !clipId) {
      continue;
    }
    const key = `${phase}:${clipId}:${stage}`;
    const current = latest.get(key);
    if (!current || isNewerTask(task, current)) latest.set(key, task);
  }
  return latest;
}

function phaseSummary(
  phase: LoopReconciliationPhase,
  clipIds: readonly string[],
  latest: Map<string, TaskRow>,
): LoopReconciliationPhaseSummary {
  const stages = PROMO_BATCH_PHASE_STAGES[phase];
  const total = clipIds.length * stages.length;
  let completed = 0;
  let blocked = 0;
  for (const clipId of clipIds) {
    for (const stage of stages) {
      const task = latest.get(`${phase}:${clipId}:${stage}`);
      if (task && isSuccessfulTask(task)) completed += 1;
      if (
        task &&
        (task.state === "failed" || task.state === "blocked" || task.state === "cancelled")
      ) {
        blocked += 1;
      }
    }
  }
  const state: LoopReconciliationPhaseState =
    blocked > 0
      ? "blocked"
      : total > 0 && completed === total
        ? "completed"
        : completed > 0
          ? "running"
          : "pending";
  return {
    phase,
    label: phase === "phase1" ? "Phase 1: text / visual" : "Phase 2: video / composite",
    stages,
    completed,
    total,
    blocked,
    percent: total === 0 ? 0 : Math.round((completed / total) * 100),
    state,
  };
}

function phaseProgress(
  taskRows: readonly TaskRow[],
  clipIds: readonly string[],
): LoopReconciliationPhaseProgress {
  const latest = phaseLatestTasks(taskRows);
  const phase1 = phaseSummary("phase1", clipIds, latest);
  const phase2Base = phaseSummary("phase2", clipIds, latest);
  const barrier =
    phase2Base.state === "completed"
      ? "complete"
      : phase1.state === "completed"
        ? "open"
        : "locked";
  return {
    phase1,
    phase2: { ...phase2Base, state: barrier === "locked" ? "waiting" : phase2Base.state },
    barrier,
  };
}

function isBlockingTask(task: TaskRow): boolean {
  return task.state === "failed" || task.state === "blocked" || taskFailureReason(task) !== null;
}

function newestTasksByStage(taskRows: readonly TaskRow[]): TaskRow[] {
  const latest = new Map<string, TaskRow>();
  for (const task of taskRows) {
    const stage = taskStageName(task) ?? task.id;
    const current = latest.get(stage);
    if (!current || isNewerTask(task, current)) latest.set(stage, task);
  }
  return [...latest.values()];
}

function taskPayloadRecord(task: TaskRow): Record<string, unknown> {
  return record(task.payload) ?? {};
}

function taskTagVector(taskRows: readonly TaskRow[]): Record<string, unknown> | null {
  for (const task of [...taskRows].sort((left, right) => (isNewerTask(right, left) ? 1 : -1))) {
    const payload = taskPayloadRecord(task);
    for (const candidate of nestedPayloadRecords(payload)) {
      const tags = firstRecord(candidate.tags, candidate.creativeTags, candidate.attributionTags);
      if (tags) return tags;
      const direct = [
        "purpose",
        "hookType",
        "hookVariantId",
        "narrativeStyleId",
        "sceneStyleId",
        "castRoles",
        "durationTier",
        "aspect",
        "gameplayProofKind",
        "gameplayProofProvenance",
        "ctaVariant",
        "audioTone",
        "engine",
        "seed",
      ].filter((key) => candidate[key] !== undefined);
      if (direct.length > 0) {
        return Object.fromEntries(direct.map((key) => [key, candidate[key]]));
      }
    }
  }
  return null;
}

function featureCardConfidence(taskRows: readonly TaskRow[]): "high" | "medium" | "low" | null {
  for (const task of taskRows) {
    const payload = taskPayloadRecord(task);
    for (const candidate of nestedPayloadRecords(payload)) {
      const featureCard = record(candidate.featureCard);
      const confidence =
        nonEmptyString(candidate.featureCardConfidence) ?? nonEmptyString(featureCard?.confidence);
      if (confidence === "low" || confidence === "medium" || confidence === "high") {
        return confidence;
      }
    }
  }
  return null;
}

/** E-05: derive real quality evidence status from task rows for new-style batches. */
function evidenceTaskStatus(taskRows: readonly TaskRow[]): EvidenceTaskStatus {
  const gateTasks = taskRows.filter((task) => {
    const stage = taskStageName(task);
    return (
      stage === "delivery_gate" ||
      stage === "delivery_gate_check" ||
      task.type === "delivery_gate_check"
    );
  });
  const latest = newestTasksByStage(gateTasks).at(-1);
  if (!latest) return "pending";
  if (latest.state === "running" || latest.state === "pending") return "running";
  if (latest.state === "failed" || latest.state === "cancelled") return "fail";
  const payload = taskPayloadRecord(latest);
  const checksArray: unknown[] = Array.isArray(payload.checks) ? payload.checks : [];
  if (checksArray.length > 0) {
    const uncertain = checksArray.some(
      (check: unknown) => record(check)?.status === "uncertain",
    );
    const failed = checksArray.some(
      (check: unknown) => record(check)?.status === "fail",
    );
    if (failed) return "fail";
    if (uncertain) return "uncertain";
    return "pass";
  }
  return "uncertain";
}

function deliveryGateState(taskRows: readonly TaskRow[]): LoopReconciliationItem["deliveryGate"] {
  const gateTasks = taskRows.filter((task) => {
    const stage = taskStageName(task);
    return (
      stage === "delivery_gate" ||
      stage === "delivery_gate_check" ||
      task.type === "delivery_gate_check"
    );
  });
  const latest = newestTasksByStage(gateTasks).at(-1);
  if (!latest) return "pending";
  if (!isSuccessfulTask(latest)) return "failed";
  const payload = taskPayloadRecord(latest);
  const gate =
    nonEmptyString(payload.gate) ??
    nonEmptyString(payload.deliveryGate) ??
    nonEmptyString(record(payload.result)?.gate);
  return gate && gate !== "pass" ? "failed" : "pass";
}

function loopParam(batch: typeof promoBatchRuns.$inferSelect, key: string): unknown {
  const params = record(batch.params) ?? {};
  const recipe = firstRecord(params.recipe, params.loopRecipe);
  return params[key] ?? recipe?.[key];
}

/**
 * Produce the reconciliation read model directly from the frozen batch row
 * and the existing task rows. It deliberately performs no writes and keeps no
 * per-clip status copy: a task retry or deletion is reflected on the next read.
 */
export function loopReconciliation(
  db: MarkArtLandDb,
  projectId: string,
  batchId: string,
): LoopReconciliation | null {
  const batch = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!batch) return null;

  const batchParams = record(batch.params) ?? {};

  const taskRows = db
    .select()
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .all()
    .filter((task) => taskBatchId(task) === batchId && taskClipId(task) !== null);
  const tasksByClip = new Map<string, TaskRow[]>();
  for (const task of taskRows) {
    const clipId = taskClipId(task);
    if (!clipId) continue;
    const rows = tasksByClip.get(clipId) ?? [];
    rows.push(task);
    tasksByClip.set(clipId, rows);
  }

  const paramCount = loopParam(batch, "count");
  const requestedCount =
    typeof paramCount === "number" && Number.isInteger(paramCount) && paramCount > 0
      ? paramCount
      : 0;
  const clipIds = [...tasksByClip.keys()].sort((left, right) => {
    const leftCreatedAt = Math.min(...(tasksByClip.get(left) ?? []).map((task) => task.createdAt));
    const rightCreatedAt = Math.min(
      ...(tasksByClip.get(right) ?? []).map((task) => task.createdAt),
    );
    if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt - rightCreatedAt;
    return left.localeCompare(right);
  });
  const planned = Math.max(requestedCount, clipIds.length);
  for (let index = clipIds.length; index < planned; index += 1) {
    const untrackedId = `untracked-${index + 1}`;
    clipIds.push(untrackedId);
    tasksByClip.set(untrackedId, []);
  }

  const isNewStyle = typeof batchParams.productionRunId === "string";
  const items = clipIds.map((clipId): LoopReconciliationItem => {
    const rows = tasksByClip.get(clipId) ?? [];
    const latestTasks = newestTasksByStage(rows);
    const blockingTask = latestTasks.find(isBlockingTask);
    const running = latestTasks.some(isRunningTask) || latestTasks.length === 0;
    const state: LoopReconciliationState = blockingTask
      ? "blocked"
      : running
        ? "running"
        : "succeeded";
    return {
      clipId,
      state,
      blockedReason: blockingTask ? taskFailureReason(blockingTask) : null,
      deliveryGate: deliveryGateState(rows),
      evidenceStatus: isNewStyle ? evidenceTaskStatus(rows) : null,
      featureCardConfidence: featureCardConfidence(rows),
      tagVector: taskTagVector(rows),
    };
  });

  const blockedByReason: Record<string, number> = {};
  for (const item of items) {
    if (item.state !== "blocked") continue;
    const reason = item.blockedReason ?? "unknown";
    blockedByReason[reason] = (blockedByReason[reason] ?? 0) + 1;
  }
  const blocked = items.filter((item) => item.state === "blocked").length;
  const succeeded = items.filter((item) => item.state === "succeeded").length;
  const running = items.filter((item) => item.state === "running").length;
  const proofItems = items.filter((item) => {
    const provenance = item.tagVector?.gameplayProofProvenance;
    return provenance === "imported" || provenance === "synthesized";
  });
  const syntheticProofs = proofItems.filter(
    (item) => item.tagVector?.gameplayProofProvenance === "synthesized",
  ).length;

  const variantAxis = loopParam(batch, "variantAxis");
  const casting = firstRecord(loopParam(batch, "casting"));
  const rawSeed = loopParam(batch, "seed") ?? casting?.seed;

  return {
    batchId,
    planned,
    succeeded,
    blocked: { total: blocked, byReason: blockedByReason },
    running,
    passedGate: items.filter((item) => item.deliveryGate === "pass").length,
    lowConfidenceFeatureCards: items.filter((item) => item.featureCardConfidence === "low").length,
    syntheticGameplayProofRatio: proofItems.length === 0 ? 0 : syntheticProofs / proofItems.length,
    variantAxis: typeof variantAxis === "string" ? variantAxis : null,
    seed: typeof rawSeed === "string" ? rawSeed : null,
    phaseProgress: phaseProgress(taskRows, clipIds),
    items,
  };
}
