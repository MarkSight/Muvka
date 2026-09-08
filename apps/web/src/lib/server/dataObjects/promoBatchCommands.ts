import { type MarkArtLandDb, creativeMemory, promoBatchRuns } from "@markartland/db";
import {
  type CreativeTags,
  CreativeTagsSchema,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { auditOwner } from "../audit/auditOwner";
import { admitEpisodeContinuity } from "../continuityAdmission";
import {
  PROMO_BATCH_PHASE_STAGES,
  PROMO_CLIP_STAGES,
  type PromoBatchPhase,
  type PromoBatchStage,
  type PromoClipStage,
} from "../promoClipPipeline";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";
import { createCreativeMemory } from "./narrativeCommands";

export type PromoBatchTerminalState = "completed" | "completed_with_failures";

export const PROMO_OUTCOME_METRICS = [
  "retention3s",
  "completionRate",
  "ctr",
  "ipm",
  "roas",
] as const;

export type PromoOutcomeMetric = (typeof PROMO_OUTCOME_METRICS)[number];
export type PromoOutcomeTag = keyof CreativeTags;
type PromoOutcomeMetricValues = Record<PromoOutcomeMetric, number | null>;
type PromoOutcomeMetricSamples = Record<PromoOutcomeMetric, number>;

const CREATIVE_TAG_KEYS = [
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
] as const satisfies readonly PromoOutcomeTag[];

export interface PromoOutcomeInput {
  batchId?: string;
  creativeId: string;
  tags: CreativeTags;
  metrics?: Partial<Record<PromoOutcomeMetric, number | null>>;
}

export interface PromoOutcomeRecord {
  version: 1;
  kind: "manual";
  id: string;
  batchId: string | null;
  creativeId: string;
  tags: CreativeTags;
  metrics: PromoOutcomeMetricValues;
  recordedAt: number;
}

export interface PromoOutcomeGroup {
  value: string;
  sampleCount: number;
  metricSamples: PromoOutcomeMetricSamples;
  averages: PromoOutcomeMetricValues;
  /** A prioritized metric used as the optional input weight for weighted casting. */
  weight: number | null;
}

export type PromoOutcomeAggregates = Record<PromoOutcomeTag, PromoOutcomeGroup[]>;
export type PromoOutcomeWeights = Record<PromoOutcomeTag, Record<string, number>>;

export interface PromoOutcomeSummary {
  record: PromoOutcomeRecord;
  aggregates: PromoOutcomeAggregates;
  weightsByTag: PromoOutcomeWeights;
  memoryId: string | null;
}

interface PromoOutcomeAggregateMemory {
  version: 1;
  kind: "promo_outcome_aggregate";
  source: "manual";
  recordCount: number;
  aggregates: PromoOutcomeAggregates;
  weightsByTag: PromoOutcomeWeights;
}

const PROMO_OUTCOME_RECORD_KIND = "promo_outcome";
const PROMO_OUTCOME_AGGREGATE_KIND = "promo_outcome_aggregate";

type PromoBatchParams = Record<string, unknown>;
type PromoBatchTaskCenter = Pick<TaskCenter, "list" | "cancel" | "createOrReuseActive">;
type PromoBatchTask = ReturnType<PromoBatchTaskCenter["list"]>[number];
type PromoBatchWorkStage = Exclude<PromoClipStage, "briefed" | "done" | "blocked">;
type PromoBatchPhaseStage = PromoBatchStage;

const PROMO_BATCH_WORK_STAGES = PROMO_CLIP_STAGES.filter(
  (stage): stage is PromoBatchWorkStage => !["briefed", "done", "blocked"].includes(stage),
);

function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

function snapshotParams(params: PromoBatchParams): PromoBatchParams {
  return JSON.parse(JSON.stringify(params)) as PromoBatchParams;
}

function taskPayload(task: PromoBatchTask): Record<string, unknown> {
  return task.payload && typeof task.payload === "object"
    ? (task.payload as Record<string, unknown>)
    : {};
}

function taskBatchId(task: PromoBatchTask): string | null {
  const value = taskPayload(task).batchId;
  return typeof value === "string" && value.trim() ? value : null;
}

function taskClipId(task: PromoBatchTask): string | null {
  const value = taskPayload(task).clipId;
  return typeof value === "string" && value.trim() ? value : null;
}

function taskStage(task: PromoBatchTask): PromoBatchWorkStage | null {
  const value = taskPayload(task).stage;
  return typeof value === "string" && PROMO_BATCH_WORK_STAGES.includes(value as PromoBatchWorkStage)
    ? (value as PromoBatchWorkStage)
    : null;
}

function taskPhase(task: PromoBatchTask): PromoBatchPhase | null {
  const value = taskPayload(task).phase;
  return value === "phase1" || value === "phase2" ? value : null;
}

function taskPhaseStage(task: PromoBatchTask): PromoBatchPhaseStage | null {
  const phase = taskPhase(task);
  const value = taskPayload(task).stage;
  if (!phase || typeof value !== "string") return null;
  return (PROMO_BATCH_PHASE_STAGES[phase] as readonly string[]).includes(value)
    ? (value as PromoBatchPhaseStage)
    : null;
}

function batchTasks(
  taskCenter: PromoBatchTaskCenter,
  projectId: string,
  batchId: string,
): PromoBatchTask[] {
  return taskCenter.list(projectId).filter((task) => taskBatchId(task) === batchId);
}

function resumeTemplates(tasks: readonly PromoBatchTask[]): PromoBatchTask[] {
  const byClip = new Map<string, PromoBatchTask[]>();
  for (const task of tasks) {
    const clipId = taskClipId(task);
    if (!clipId || (!taskStage(task) && !taskPhaseStage(task))) continue;
    const clipTasks = byClip.get(clipId) ?? [];
    clipTasks.push(task);
    byClip.set(clipId, clipTasks);
  }

  const templates: PromoBatchTask[] = [];
  for (const clipTasks of byClip.values()) {
    const phaseTasks = clipTasks.filter(
      (task) => taskPhase(task) !== null && taskPhaseStage(task) !== null,
    );
    if (phaseTasks.length > 0) {
      const phase1 = resumePhaseTemplate(phaseTasks, "phase1");
      if (phase1.template) {
        templates.push(phase1.template);
        continue;
      }
      if (!phase1.complete) continue;

      const phase2 = resumePhaseTemplate(phaseTasks, "phase2");
      if (phase2.template) templates.push(phase2.template);
      continue;
    }

    const completedStages = new Set(
      clipTasks
        .filter((task) => task.state === "succeeded")
        .map((task) => taskStage(task))
        .filter((stage): stage is PromoBatchWorkStage => stage !== null),
    );
    const currentStage = PROMO_BATCH_WORK_STAGES.find((stage) => !completedStages.has(stage));
    if (!currentStage) continue;

    const currentStageTasks = clipTasks.filter((task) => taskStage(task) === currentStage);
    if (currentStageTasks.some((task) => task.state === "pending" || task.state === "running")) {
      continue;
    }
    const template = currentStageTasks
      .filter((task) => task.state === "cancelled")
      .sort((left, right) => right.createdAt - left.createdAt)[0];
    if (template) templates.push(template);
  }
  return templates;
}

function resumePhaseTemplate(
  tasks: readonly PromoBatchTask[],
  phase: PromoBatchPhase,
): { complete: boolean; template?: PromoBatchTask } {
  const phaseTasks = tasks.filter(
    (task) => taskPhase(task) === phase && taskPhaseStage(task) !== null,
  );
  if (phaseTasks.length === 0) return { complete: false };

  const completedStages = new Set(
    phaseTasks
      .filter((task) => task.state === "succeeded")
      .map((task) => taskPhaseStage(task))
      .filter((stage): stage is PromoBatchPhaseStage => stage !== null),
  );
  const currentStage = PROMO_BATCH_PHASE_STAGES[phase].find((stage) => !completedStages.has(stage));
  if (!currentStage) return { complete: true };

  const currentStageTasks = phaseTasks.filter((task) => taskPhaseStage(task) === currentStage);
  if (currentStageTasks.some((task) => task.state === "pending" || task.state === "running")) {
    return { complete: false };
  }
  const template = currentStageTasks
    .filter((task) => task.state === "cancelled")
    .sort((left, right) => right.createdAt - left.createdAt)[0];
  return { complete: false, ...(template ? { template } : {}) };
}

function taskCreationInput(
  task: PromoBatchTask,
): Parameters<PromoBatchTaskCenter["createOrReuseActive"]>[0] {
  return {
    projectId: task.projectId,
    type: task.type as Parameters<PromoBatchTaskCenter["createOrReuseActive"]>[0]["type"],
    relatedObject: task.relatedObject,
    model: task.model,
    description: task.description,
    // Preserve the legacy batch association during recovery. New promo clip
    // creation omits batchId in createPromoClipTask, where task identity is
    // first established; this path only recreates an existing cancelled row.
    payload: task.payload,
    maxRetries: task.maxRetries,
  };
}

export interface PromoBatchContinuityAdmissionItem {
  episodeId: string;
  ready: boolean;
  code: string | null;
  admission: ReturnType<typeof admitEpisodeContinuity>;
}

export interface PromoBatchContinuityAdmission {
  ready: boolean;
  items: PromoBatchContinuityAdmissionItem[];
}

function episodeIdsFromParams(params: PromoBatchParams): string[] {
  const value = params.episodeIds;
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value.flatMap((episodeId) =>
        typeof episodeId === "string" && episodeId.trim() ? [episodeId.trim()] : [],
      ),
    ),
  ];
}

function taskEpisodeId(task: PromoBatchTask): string | null {
  const value = taskPayload(task).scriptEpisodeId;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * Batch adapter for the sole continuity admission owner. Every episode is
 * evaluated even after one denial so callers retain deterministic per-item
 * evidence instead of collapsing the batch to the first failure.
 */
export function admitPromoBatchContinuity(
  db: MarkArtLandDb,
  projectId: string,
  episodeIds: readonly string[],
  confirmed = false,
): PromoBatchContinuityAdmission {
  const items = [...new Set(episodeIds.map((episodeId) => episodeId.trim()).filter(Boolean))].map(
    (episodeId): PromoBatchContinuityAdmissionItem => {
      const admission = admitEpisodeContinuity(db, { projectId, episodeId, confirmed });
      const ready = admission.ok && admission.value.decision === "ready";
      const code = admission.ok
        ? ready
          ? null
          : (admission.value.errorCode ?? "continuity_unavailable")
        : admission.code;
      return { episodeId, ready, code, admission };
    },
  );
  return { ready: items.every((item) => item.ready), items };
}

function continuityFailure(admission: PromoBatchContinuityAdmission): DomainResult<never> {
  const firstDenied = admission.items.find((item) => !item.ready);
  return domainFailure("operation_failed", firstDenied?.code ?? "continuity_unavailable", {
    details: { admissions: admission.items },
  });
}

function emptyMetricValues(): PromoOutcomeMetricValues {
  return Object.fromEntries(
    PROMO_OUTCOME_METRICS.map((metric) => [metric, null]),
  ) as PromoOutcomeMetricValues;
}

function emptyMetricSamples(): PromoOutcomeMetricSamples {
  return Object.fromEntries(
    PROMO_OUTCOME_METRICS.map((metric) => [metric, 0]),
  ) as PromoOutcomeMetricSamples;
}

function normalizeMetrics(
  metrics: PromoOutcomeInput["metrics"],
): { ok: true; value: PromoOutcomeMetricValues } | { ok: false; message: string } {
  const normalized = emptyMetricValues();
  for (const metric of PROMO_OUTCOME_METRICS) {
    const value = metrics?.[metric];
    if (value === undefined || value === null) continue;
    if (!Number.isFinite(value) || value < 0) {
      return {
        ok: false,
        message: `${metric} must be a finite non-negative number or null`,
      };
    }
    normalized[metric] = value;
  }
  return { ok: true, value: normalized };
}

function tagValues(value: CreativeTags[PromoOutcomeTag]): string[] {
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

function feedbackWeight(averages: PromoOutcomeMetricValues): number | null {
  for (const metric of ["roas", "ipm", "ctr", "completionRate", "retention3s"] as const) {
    const value = averages[metric];
    if (value !== null) return value;
  }
  return null;
}

function compareGroups(left: PromoOutcomeGroup, right: PromoOutcomeGroup): number {
  const leftWeight = left.weight ?? Number.NEGATIVE_INFINITY;
  const rightWeight = right.weight ?? Number.NEGATIVE_INFINITY;
  if (leftWeight !== rightWeight) return rightWeight - leftWeight;
  if (left.sampleCount !== right.sampleCount) return right.sampleCount - left.sampleCount;
  return left.value < right.value ? -1 : left.value > right.value ? 1 : 0;
}

function aggregateOutcomes(records: readonly PromoOutcomeRecord[]): {
  aggregates: PromoOutcomeAggregates;
  weightsByTag: PromoOutcomeWeights;
} {
  type Accumulator = {
    value: string;
    sampleCount: number;
    sums: Record<PromoOutcomeMetric, number>;
    metricSamples: PromoOutcomeMetricSamples;
  };

  const accumulators = Object.fromEntries(
    CREATIVE_TAG_KEYS.map((key) => [key, new Map<string, Accumulator>()]),
  ) as Record<PromoOutcomeTag, Map<string, Accumulator>>;

  for (const record of records) {
    for (const key of CREATIVE_TAG_KEYS) {
      for (const value of tagValues(record.tags[key])) {
        const groups = accumulators[key];
        const current = groups.get(value) ?? {
          value,
          sampleCount: 0,
          sums: Object.fromEntries(PROMO_OUTCOME_METRICS.map((metric) => [metric, 0])) as Record<
            PromoOutcomeMetric,
            number
          >,
          metricSamples: emptyMetricSamples(),
        };
        current.sampleCount += 1;
        for (const metric of PROMO_OUTCOME_METRICS) {
          const metricValue = record.metrics[metric];
          if (metricValue === null) continue;
          current.sums[metric] += metricValue;
          current.metricSamples[metric] += 1;
        }
        groups.set(value, current);
      }
    }
  }

  const aggregates = {} as PromoOutcomeAggregates;
  const weightsByTag = {} as PromoOutcomeWeights;
  for (const key of CREATIVE_TAG_KEYS) {
    const groups: PromoOutcomeGroup[] = [];
    const weights: Record<string, number> = {};
    for (const accumulator of accumulators[key].values()) {
      const averages = emptyMetricValues();
      for (const metric of PROMO_OUTCOME_METRICS) {
        const samples = accumulator.metricSamples[metric];
        averages[metric] = samples > 0 ? accumulator.sums[metric] / samples : null;
      }
      const weight = feedbackWeight(averages);
      groups.push({
        value: accumulator.value,
        sampleCount: accumulator.sampleCount,
        metricSamples: accumulator.metricSamples,
        averages,
        weight,
      });
      if (weight !== null) weights[accumulator.value] = weight;
    }
    groups.sort(compareGroups);
    aggregates[key] = groups;
    weightsByTag[key] = weights;
  }

  return { aggregates, weightsByTag };
}

function parseOutcomeRecord(content: string): PromoOutcomeRecord | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Partial<PromoOutcomeRecord>;
    if (
      record.version !== 1 ||
      record.kind !== "manual" ||
      typeof record.id !== "string" ||
      typeof record.creativeId !== "string" ||
      typeof record.recordedAt !== "number"
    ) {
      return null;
    }
    const tags = CreativeTagsSchema.safeParse(record.tags);
    if (!tags.success) return null;
    const metrics = normalizeMetrics(record.metrics);
    if (!metrics.ok) return null;
    return {
      version: 1,
      kind: "manual",
      id: record.id,
      batchId: typeof record.batchId === "string" ? record.batchId : null,
      creativeId: record.creativeId,
      tags: tags.data,
      metrics: metrics.value,
      recordedAt: record.recordedAt,
    };
  } catch {
    return null;
  }
}

function storedOutcomeRecords(db: MarkArtLandDb, projectId: string): PromoOutcomeRecord[] {
  return db
    .select({ kind: creativeMemory.kind, content: creativeMemory.content })
    .from(creativeMemory)
    .where(eq(creativeMemory.projectId, projectId))
    .all()
    .filter((row) => row.kind === PROMO_OUTCOME_RECORD_KIND)
    .flatMap((row) => {
      const parsed = parseOutcomeRecord(row.content);
      return parsed ? [parsed] : [];
    });
}

function summaryFor(
  records: readonly PromoOutcomeRecord[],
  record: PromoOutcomeRecord,
  memoryId: string | null,
): PromoOutcomeSummary {
  const { aggregates, weightsByTag } = aggregateOutcomes(records);
  return { record, aggregates, weightsByTag, memoryId };
}

function traceWrite(
  context: OperationContext,
  action: string,
  batchId: string,
  state: string,
  aggregate = "promo_batch_runs",
): void {
  auditOwner.event("state_write", {
    aggregate,
    action,
    batchId,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
    state,
  });
}

/** Check if a batch row was created for the new production-run pipeline (E-05). */
export function isProductionRunBatch(
  batch: typeof promoBatchRuns.$inferSelect,
): boolean {
  const params = (batch.params ?? {}) as Record<string, unknown>;
  return typeof params.productionRunId === "string" && params.productionRunId.trim().length > 0;
}

/** Check if a batch row is a legacy (pre-E-05) batch that should keep historical behaviour. */
export function isLegacyBatch(batch: typeof promoBatchRuns.$inferSelect): boolean {
  return !isProductionRunBatch(batch);
}

export function createPromoBatchRun(
  db: MarkArtLandDb,
  context: OperationContext,
  input: {
    id?: string;
    name?: string;
    params: PromoBatchParams;
    confirmed?: boolean;
    pipelineVersion?: string | null;
    productionRunId?: string | null;
  },
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");

  // E-05: new batches in production mode must bind to a production run.
  const pipelineVersion = input.pipelineVersion?.trim() || null;
  const productionRunId = input.productionRunId?.trim() || null;
  if (pipelineVersion && !productionRunId) {
    return domainFailure(
      "invalid_input",
      "production batches must specify a productionRunId",
    );
  }

  const continuity = admitPromoBatchContinuity(
    db,
    projectId,
    episodeIdsFromParams(input.params),
    input.confirmed === true,
  );
  if (!continuity.ready) return continuityFailure(continuity);
  const id = input.id ?? newId("batch");
  if (
    db.select({ id: promoBatchRuns.id }).from(promoBatchRuns).where(eq(promoBatchRuns.id, id)).get()
  ) {
    return domainFailure("already_exists", "Promo batch already exists");
  }
  const timestamp = now();
  const params: Record<string, unknown> = {
    ...snapshotParams(input.params),
  };
  if (pipelineVersion) params.pipelineVersion = pipelineVersion;
  if (productionRunId) params.productionRunId = productionRunId;

  const row = {
    id,
    projectId,
    name: input.name ?? "",
    params,
    state: "pending",
    stopRequested: false,
    createdAt: timestamp,
    updatedAt: timestamp,
  } satisfies typeof promoBatchRuns.$inferInsert;
  db.insert(promoBatchRuns).values(row).run();
  traceWrite(context, "create", id, row.state);
  return domainSuccess(row, [projectChange("promo_batches", { projectId, objectId: id })]);
}

export function recordOutcome(
  db: MarkArtLandDb,
  context: OperationContext,
  input: PromoOutcomeInput,
): DomainResult<PromoOutcomeSummary> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");

  const creativeId = input.creativeId.trim();
  if (!creativeId) return domainFailure("invalid_input", "creativeId is required");

  const batchId = input.batchId?.trim() || null;
  if (input.batchId !== undefined && !batchId) {
    return domainFailure("invalid_input", "batchId must not be blank");
  }
  if (batchId) {
    const batch = db
      .select({ id: promoBatchRuns.id })
      .from(promoBatchRuns)
      .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
      .get();
    if (!batch) return domainFailure("invalid_relation", "Promo batch does not belong to project");
  }

  const tags = CreativeTagsSchema.safeParse(input.tags);
  if (!tags.success) {
    return domainFailure("invalid_input", "creative tags are invalid", {
      details: tags.error.issues,
    });
  }
  const metrics = normalizeMetrics(input.metrics);
  if (!metrics.ok) return domainFailure("invalid_input", metrics.message);

  const records = storedOutcomeRecords(db, projectId);
  const existing = records.find((record) => record.creativeId === creativeId);
  if (existing) {
    const aggregateMemory = db
      .select({ id: creativeMemory.id })
      .from(creativeMemory)
      .where(
        and(
          eq(creativeMemory.projectId, projectId),
          eq(creativeMemory.kind, PROMO_OUTCOME_AGGREGATE_KIND),
        ),
      )
      .all()
      .at(-1);
    return domainSuccess(summaryFor(records, existing, aggregateMemory?.id ?? null), [], {
      reused: true,
    });
  }

  const record: PromoOutcomeRecord = {
    version: 1,
    kind: "manual",
    id: newId("outcome"),
    batchId,
    creativeId,
    tags: tags.data,
    metrics: metrics.value,
    recordedAt: now(),
  };
  const nextRecords = [...records, record];
  const { aggregates, weightsByTag } = aggregateOutcomes(nextRecords);

  const recordMemory = createCreativeMemory(db, context, {
    kind: PROMO_OUTCOME_RECORD_KIND,
    title: `Promo outcome ${creativeId}`,
    content: JSON.stringify(record),
  });
  if (!recordMemory.ok) return recordMemory;

  const aggregate: PromoOutcomeAggregateMemory = {
    version: 1,
    kind: "promo_outcome_aggregate",
    source: "manual",
    recordCount: nextRecords.length,
    aggregates,
    weightsByTag,
  };
  const aggregateMemory = createCreativeMemory(db, context, {
    kind: PROMO_OUTCOME_AGGREGATE_KIND,
    title: "Promo outcome aggregates",
    content: JSON.stringify(aggregate),
  });
  if (!aggregateMemory.ok) return aggregateMemory;

  traceWrite(context, "record_outcome", batchId ?? creativeId, "recorded", "creative_memory");
  return domainSuccess({ record, aggregates, weightsByTag, memoryId: aggregateMemory.value.id }, [
    ...recordMemory.changes,
    ...aggregateMemory.changes,
  ]);
}

export function stopBatch(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
  taskCenter?: PromoBatchTaskCenter,
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!current) return domainFailure("not_found", "Promo batch not found");
  if (current.state === "completed" || current.state === "completed_with_failures") {
    return domainSuccess(current, [], { reused: true });
  }
  if (current.stopRequested) return domainSuccess(current, [], { reused: true });
  db.update(promoBatchRuns)
    .set({ stopRequested: true, state: "stopping", updatedAt: now() })
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .run();
  if (taskCenter) {
    for (const task of taskCenter.list(projectId, ["pending", "running"])) {
      if (taskBatchId(task) === batchId) taskCenter.cancel(task.id);
    }
  }
  const value = db.select().from(promoBatchRuns).where(eq(promoBatchRuns.id, batchId)).get();
  if (!value)
    return domainFailure("operation_failed", "Promo batch disappeared after stop request");
  traceWrite(context, "request_stop", batchId, value.state);
  return domainSuccess(value, [projectChange("promo_batches", { projectId, objectId: batchId })]);
}

/** Backward-compatible batch-row command for callers that only own the database. */
export function requestPromoBatchStop(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  return stopBatch(db, context, batchId);
}

export function resumeBatch(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
  taskCenter?: PromoBatchTaskCenter,
  options: { confirmed?: boolean } = {},
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!current) return domainFailure("not_found", "Promo batch not found");
  if (current.state === "completed" || current.state === "completed_with_failures") {
    return domainSuccess(current, [], { reused: true });
  }
  if (!current.stopRequested && current.state !== "stopping") {
    return domainSuccess(current, [], { reused: true });
  }

  const templates = taskCenter ? resumeTemplates(batchTasks(taskCenter, projectId, batchId)) : [];
  const episodeIds = [
    ...episodeIdsFromParams(current.params as PromoBatchParams),
    ...templates.flatMap((template) => {
      const episodeId = taskEpisodeId(template);
      return episodeId ? [episodeId] : [];
    }),
  ];
  const continuity = admitPromoBatchContinuity(
    db,
    projectId,
    episodeIds,
    options.confirmed === true,
  );
  if (!continuity.ready) return continuityFailure(continuity);
  db.update(promoBatchRuns)
    .set({ stopRequested: false, state: "pending", updatedAt: now() })
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .run();
  for (const template of templates) {
    const episodeId = taskEpisodeId(template);
    if (episodeId) {
      const recreateAdmission = admitPromoBatchContinuity(
        db,
        projectId,
        [episodeId],
        options.confirmed === true,
      );
      if (!recreateAdmission.ready) continue;
    }
    taskCenter?.createOrReuseActive(taskCreationInput(template));
  }

  const value = db.select().from(promoBatchRuns).where(eq(promoBatchRuns.id, batchId)).get();
  if (!value) return domainFailure("operation_failed", "Promo batch disappeared after resume");
  traceWrite(context, "resume", batchId, value.state);
  return domainSuccess(value, [projectChange("promo_batches", { projectId, objectId: batchId })]);
}

export function finalizePromoBatchRun(
  db: MarkArtLandDb,
  context: OperationContext,
  batchId: string,
  state: PromoBatchTerminalState,
): DomainResult<typeof promoBatchRuns.$inferSelect> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(promoBatchRuns)
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .get();
  if (!current) return domainFailure("not_found", "Promo batch not found");
  if (current.state === state) return domainSuccess(current, [], { reused: true });
  if (current.state === "completed" || current.state === "completed_with_failures") {
    return domainFailure("invalid_transition", "Promo batch already has a terminal state");
  }
  db.update(promoBatchRuns)
    .set({ state, updatedAt: now() })
    .where(and(eq(promoBatchRuns.projectId, projectId), eq(promoBatchRuns.id, batchId)))
    .run();
  const value = db.select().from(promoBatchRuns).where(eq(promoBatchRuns.id, batchId)).get();
  if (!value)
    return domainFailure("operation_failed", "Promo batch disappeared after finalization");
  traceWrite(context, "finalize", batchId, value.state);
  return domainSuccess(value, [projectChange("promo_batches", { projectId, objectId: batchId })]);
}
