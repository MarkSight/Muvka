import { createHash } from "node:crypto";
import {
  type MarkArtLandDb,
  deliveryGateRuns,
  deliveryTimelineItems,
  deliveryTimelines,
  mediaCandidates,
  projects,
  scriptEpisodes,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId, now } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { auditOwner } from "./audit/auditOwner";
import {
  type DomainFailure,
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./dataObjects/contracts";

export const DELIVERY_TIMELINE_STATUSES = [
  "preview",
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "stale",
] as const;

export type DeliveryTimelineStatus = (typeof DELIVERY_TIMELINE_STATUSES)[number];
export type DeliveryTimeline = typeof deliveryTimelines.$inferSelect;
export type DeliveryTimelineItem = typeof deliveryTimelineItems.$inferSelect;

export interface DeliveryTimelineItemInput {
  scriptEpisodeId: string;
  videoTrackId: string;
  selectedCompositeId: string;
  inMs: number;
  outMs: number;
  transition?: Record<string, unknown>;
  audio?: Record<string, unknown>;
  subtitle?: Record<string, unknown>;
  overlay?: Record<string, unknown>;
  gateRunIds: string[];
}

export interface PreviewDeliveryTimelineInput {
  timelineKey: string;
  aspectRatio: string;
  locale: string;
  items: DeliveryTimelineItemInput[];
}

export interface DeliveryTimelineSnapshot {
  timeline: DeliveryTimeline;
  items: DeliveryTimelineItem[];
  effectiveStatus: DeliveryTimelineStatus;
  stale: boolean;
  staleReason: string | null;
}

export interface DeliveryTimelineWorkerRead extends DeliveryTimelineSnapshot {
  taskId: string;
}

type TimelineDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;
type TransactionalTimelineDb = TimelineDb & {
  transaction<T>(callback: (tx: TimelineDb) => T): T;
};

interface ResolvedItem {
  input: DeliveryTimelineItemInput;
  episodeOrder: number;
  clipOrder: number;
  source: Record<string, unknown>;
}

function projectIdFrom(context: OperationContext): string | null {
  return context.projectId?.trim() || null;
}

function required(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized || null;
}

function isFailure<T>(value: DomainResult<T>): value is DomainFailure {
  return !value.ok;
}

function withTransaction<T>(db: TimelineDb, callback: (tx: TimelineDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalTimelineDb).transaction(callback);
  }
  return callback(db);
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, sortJson(child)]),
  );
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function jsonRecord(
  value: Record<string, unknown> | undefined,
  field: string,
): DomainResult<Record<string, unknown>> {
  const normalized = value ?? {};
  try {
    if (JSON.stringify(normalized) === undefined) {
      return domainFailure("invalid_input", `${field} must be JSON-compatible`);
    }
  } catch {
    return domainFailure("invalid_input", `${field} must be JSON-compatible`);
  }
  return domainSuccess(normalized);
}

function traceWrite(
  context: OperationContext,
  action: string,
  timelineId: string,
  status: DeliveryTimelineStatus,
): void {
  auditOwner.event("state_write", {
    aggregate: "delivery_timelines",
    action,
    timelineId,
    status,
    projectId: context.projectId ?? null,
    actor: context.actor,
    source: context.source,
    operationId: context.operationId,
  });
}

function ownedTimeline(db: TimelineDb, projectId: string, timelineId: string) {
  return db
    .select()
    .from(deliveryTimelines)
    .where(and(eq(deliveryTimelines.projectId, projectId), eq(deliveryTimelines.id, timelineId)))
    .get();
}

function timelineItems(db: TimelineDb, projectId: string, timelineId: string) {
  return db
    .select()
    .from(deliveryTimelineItems)
    .where(
      and(
        eq(deliveryTimelineItems.projectId, projectId),
        eq(deliveryTimelineItems.timelineId, timelineId),
      ),
    )
    .orderBy(asc(deliveryTimelineItems.order), asc(deliveryTimelineItems.id))
    .all();
}

function resolveShotFacts(
  db: TimelineDb,
  projectId: string,
  episodeId: string,
  trackId: string,
  legacyStoryboardId: string | null,
): DomainResult<Array<{ id: string; order: number; relationOrder: number }>> {
  const relations = db
    .select({
      storyboardId: videoTrackStoryboards.storyboardId,
      relationOrder: videoTrackStoryboards.order,
    })
    .from(videoTrackStoryboards)
    .where(
      and(
        eq(videoTrackStoryboards.projectId, projectId),
        eq(videoTrackStoryboards.videoTrackId, trackId),
      ),
    )
    .orderBy(asc(videoTrackStoryboards.order), asc(videoTrackStoryboards.storyboardId))
    .all();

  const relationIds = relations.map((row) => row.storyboardId);
  const fallbackIds =
    relationIds.length > 0
      ? []
      : db
          .select({ id: storyboards.id })
          .from(storyboards)
          .where(
            and(
              eq(storyboards.projectId, projectId),
              eq(storyboards.scriptEpisodeId, episodeId),
              eq(storyboards.trackId, trackId),
            ),
          )
          .orderBy(asc(storyboards.order), asc(storyboards.id))
          .all()
          .map((row) => row.id);
  const ids =
    relationIds.length > 0
      ? relationIds
      : fallbackIds.length > 0
        ? fallbackIds
        : legacyStoryboardId
          ? [legacyStoryboardId]
          : [];
  if (ids.length === 0) {
    return domainFailure("invalid_relation", "Every timeline track must contain at least one shot");
  }
  if (new Set(ids).size !== ids.length) {
    return domainFailure("invalid_input", "A timeline track contains duplicate shots");
  }

  const rows = db
    .select({
      id: storyboards.id,
      projectId: storyboards.projectId,
      episodeId: storyboards.scriptEpisodeId,
      order: storyboards.order,
    })
    .from(storyboards)
    .where(inArray(storyboards.id, ids))
    .all();
  if (
    rows.length !== ids.length ||
    rows.some((row) => row.projectId !== projectId || row.episodeId !== episodeId)
  ) {
    return domainFailure(
      "invalid_relation",
      "Timeline shots must exist in the same project and episode",
    );
  }
  const byId = new Map(rows.map((row) => [row.id, row]));
  const relationOrder = new Map(relations.map((row) => [row.storyboardId, row.relationOrder]));
  return domainSuccess(
    ids
      .map((id, index) => ({
        id,
        order: byId.get(id)?.order ?? 0,
        relationOrder: relationOrder.get(id) ?? index,
      }))
      .sort(
        (left, right) =>
          left.order - right.order ||
          left.relationOrder - right.relationOrder ||
          left.id.localeCompare(right.id),
      ),
  );
}

function resolveItem(
  db: TimelineDb,
  projectId: string,
  aspectRatio: string,
  input: DeliveryTimelineItemInput,
): DomainResult<ResolvedItem> {
  const scriptEpisodeId = required(input.scriptEpisodeId);
  const videoTrackId = required(input.videoTrackId);
  const selectedCompositeId = required(input.selectedCompositeId);
  if (!scriptEpisodeId || !videoTrackId || !selectedCompositeId) {
    return domainFailure(
      "invalid_input",
      "scriptEpisodeId, videoTrackId, and selectedCompositeId are required",
    );
  }
  if (
    !Number.isInteger(input.inMs) ||
    !Number.isInteger(input.outMs) ||
    input.inMs < 0 ||
    input.outMs <= input.inMs
  ) {
    return domainFailure("invalid_input", "inMs and outMs must define a positive integer range");
  }
  if (!Array.isArray(input.gateRunIds) || input.gateRunIds.length === 0) {
    return domainFailure("invalid_input", "gateRunIds must contain current passing evidence");
  }
  const gateRunIds = input.gateRunIds.map((id) => id.trim());
  if (gateRunIds.some((id) => !id) || new Set(gateRunIds).size !== gateRunIds.length) {
    return domainFailure("invalid_input", "gateRunIds must be non-empty and unique");
  }
  for (const [field, value] of [
    ["transition", input.transition],
    ["audio", input.audio],
    ["subtitle", input.subtitle],
    ["overlay", input.overlay],
  ] as const) {
    const parsed = jsonRecord(value, field);
    if (isFailure(parsed)) return parsed;
  }

  const episode = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, scriptEpisodeId)))
    .get();
  if (!episode)
    return domainFailure("invalid_relation", "Script episode does not belong to project");
  const track = db
    .select()
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
    .get();
  if (!track || track.scriptEpisodeId !== episode.id) {
    return domainFailure("invalid_relation", "Video track does not belong to the timeline episode");
  }
  if (track.aspectRatio && track.aspectRatio !== aspectRatio) {
    return domainFailure(
      "invalid_relation",
      "Video track aspect does not match the timeline aspect",
    );
  }

  const composite = db
    .select()
    .from(mediaCandidates)
    .where(
      and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, selectedCompositeId)),
    )
    .get();
  if (
    !composite ||
    composite.targetKind !== "video_track" ||
    composite.targetId !== track.id ||
    composite.mediaKind !== "video_composite"
  ) {
    return domainFailure(
      "invalid_relation",
      "Selected composite does not belong to the video track",
    );
  }
  if (!composite.selected || composite.state !== "succeeded" || !composite.filePath) {
    return domainFailure("invalid_transition", "Selected composite must be available and selected");
  }

  const gates = db
    .select()
    .from(deliveryGateRuns)
    .where(inArray(deliveryGateRuns.id, gateRunIds))
    .all();
  if (
    gates.length !== gateRunIds.length ||
    gates.some(
      (gate) =>
        gate.projectId !== projectId || gate.candidateId !== composite.id || gate.status !== "pass",
    )
  ) {
    return domainFailure(
      "invalid_relation",
      "Every gate run must be a current pass for the selected composite",
    );
  }

  const shots = resolveShotFacts(db, projectId, episode.id, track.id, track.storyboardId);
  if (isFailure(shots)) return shots;
  const normalizedInput: DeliveryTimelineItemInput = {
    scriptEpisodeId: episode.id,
    videoTrackId: track.id,
    selectedCompositeId: composite.id,
    inMs: input.inMs,
    outMs: input.outMs,
    transition: input.transition ?? {},
    audio: input.audio ?? {},
    subtitle: input.subtitle ?? {},
    overlay: input.overlay ?? {},
    gateRunIds: [...gateRunIds].sort(),
  };
  return domainSuccess({
    input: normalizedInput,
    episodeOrder: episode.episode,
    clipOrder: track.order,
    source: {
      episode: {
        id: episode.id,
        order: episode.episode,
        version: episode.version,
        updatedAt: episode.updatedAt,
      },
      track: {
        id: track.id,
        episodeId: track.scriptEpisodeId,
        order: track.order,
        selectedCandidateId: track.selectedCandidateId,
        aspectRatio: track.aspectRatio,
        resolution: track.resolution,
        durationSec: track.durationSec,
        updatedAt: track.updatedAt,
      },
      shots: shots.value,
      composite: {
        id: composite.id,
        targetKind: composite.targetKind,
        targetId: composite.targetId,
        mediaKind: composite.mediaKind,
        filePath: composite.filePath,
        state: composite.state,
        selected: composite.selected,
        selectedAt: composite.selectedAt,
      },
      gates: gates
        .map((gate) => ({
          id: gate.id,
          candidateKind: gate.candidateKind,
          candidateId: gate.candidateId,
          policyVersion: gate.policyVersion,
          sourceFingerprint: gate.sourceFingerprint,
          status: gate.status,
          updatedAt: gate.updatedAt,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    },
  });
}

function resolveSnapshot(
  db: TimelineDb,
  projectId: string,
  aspectRatio: string,
  locale: string,
  inputs: DeliveryTimelineItemInput[],
): DomainResult<{ items: ResolvedItem[]; sourceFingerprint: string }> {
  if (inputs.length === 0) return domainFailure("invalid_input", "Timeline items are required");
  const trackIds = inputs.map((item) => item.videoTrackId.trim());
  const compositeIds = inputs.map((item) => item.selectedCompositeId.trim());
  if (
    new Set(trackIds).size !== trackIds.length ||
    new Set(compositeIds).size !== compositeIds.length
  ) {
    return domainFailure("invalid_input", "Timeline tracks and selected composites must be unique");
  }
  const resolved: ResolvedItem[] = [];
  for (const input of inputs) {
    const item = resolveItem(db, projectId, aspectRatio, input);
    if (isFailure(item)) return item;
    resolved.push(item.value);
  }
  const shotIds = resolved.flatMap((item) =>
    (item.source.shots as Array<{ id: string }>).map((shot) => shot.id),
  );
  if (new Set(shotIds).size !== shotIds.length) {
    return domainFailure("invalid_input", "A shot cannot belong to more than one timeline clip");
  }
  resolved.sort((left, right) => {
    const leftShot = (left.source.shots as Array<{ order: number }>)[0]?.order ?? 0;
    const rightShot = (right.source.shots as Array<{ order: number }>)[0]?.order ?? 0;
    return (
      left.episodeOrder - right.episodeOrder ||
      left.clipOrder - right.clipOrder ||
      leftShot - rightShot ||
      left.input.scriptEpisodeId.localeCompare(right.input.scriptEpisodeId) ||
      left.input.videoTrackId.localeCompare(right.input.videoTrackId)
    );
  });
  return domainSuccess({
    items: resolved,
    sourceFingerprint: fingerprint({
      aspectRatio,
      locale,
      items: resolved.map((item) => ({ input: item.input, source: item.source })),
    }),
  });
}

function currentSnapshotFingerprint(
  db: TimelineDb,
  timeline: DeliveryTimeline,
  items: DeliveryTimelineItem[],
): DomainResult<string> {
  const resolved = resolveSnapshot(
    db,
    timeline.projectId,
    timeline.aspectRatio,
    timeline.locale,
    items.map((item) => ({
      scriptEpisodeId: item.scriptEpisodeId,
      videoTrackId: item.videoTrackId,
      selectedCompositeId: item.selectedCompositeId,
      inMs: item.inMs,
      outMs: item.outMs,
      transition: item.transition,
      audio: item.audio,
      subtitle: item.subtitle,
      overlay: item.overlay,
      gateRunIds: item.gateRunIds,
    })),
  );
  return isFailure(resolved) ? resolved : domainSuccess(resolved.value.sourceFingerprint);
}

function readSnapshot(
  db: TimelineDb,
  projectId: string,
  timelineId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const timeline = ownedTimeline(db, projectId, timelineId);
  if (!timeline) return domainFailure("not_found", "Delivery timeline not found");
  const items = timelineItems(db, projectId, timeline.id);
  const current = currentSnapshotFingerprint(db, timeline, items);
  const stale = isFailure(current) || current.value !== timeline.sourceFingerprint;
  const staleReason = isFailure(current)
    ? current.message
    : stale
      ? "Timeline source fingerprint changed"
      : null;
  return domainSuccess({
    timeline,
    items,
    effectiveStatus: stale ? "stale" : (timeline.status as DeliveryTimelineStatus),
    stale,
    staleReason,
  });
}

/**
 * Creates an immutable, canonically ordered preview. Repeating a timelineKey with the same frozen
 * source reuses the row; the same key with different inputs is rejected instead of overwritten.
 */
export function previewDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  input: PreviewDeliveryTimelineInput,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const timelineKey = required(input.timelineKey);
  const aspectRatio = required(input.aspectRatio);
  const locale = required(input.locale);
  if (!timelineKey || !aspectRatio || !locale) {
    return domainFailure("invalid_input", "timelineKey, aspectRatio, and locale are required");
  }
  if (!db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).get()) {
    return domainFailure("not_found", "Project not found");
  }

  return withTransaction(db, (tx) => {
    const snapshot = resolveSnapshot(tx, projectId, aspectRatio, locale, input.items);
    if (isFailure(snapshot)) return snapshot;
    const timestamp = now();
    const id = newId("dtl");
    tx.insert(deliveryTimelines)
      .values({
        id,
        projectId,
        timelineKey,
        sourceFingerprint: snapshot.value.sourceFingerprint,
        aspectRatio,
        locale,
        status: "preview",
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .onConflictDoNothing()
      .run();
    const stored = tx
      .select()
      .from(deliveryTimelines)
      .where(
        and(
          eq(deliveryTimelines.projectId, projectId),
          eq(deliveryTimelines.timelineKey, timelineKey),
        ),
      )
      .get();
    if (!stored) return domainFailure("operation_failed", "Delivery timeline was not persisted");
    if (stored.sourceFingerprint !== snapshot.value.sourceFingerprint) {
      return domainFailure("already_exists", "timelineKey already names a different snapshot", {
        details: { reason: "timeline_stale", timelineId: stored.id },
      });
    }
    const reused = stored.id !== id;
    if (!reused) {
      snapshot.value.items.forEach((item, order) => {
        tx.insert(deliveryTimelineItems)
          .values({
            id: newId("dti"),
            projectId,
            timelineId: stored.id,
            scriptEpisodeId: item.input.scriptEpisodeId,
            videoTrackId: item.input.videoTrackId,
            selectedCompositeId: item.input.selectedCompositeId,
            order,
            episodeOrder: item.episodeOrder,
            clipOrder: item.clipOrder,
            inMs: item.input.inMs,
            outMs: item.input.outMs,
            transition: item.input.transition ?? {},
            audio: item.input.audio ?? {},
            subtitle: item.input.subtitle ?? {},
            overlay: item.input.overlay ?? {},
            gateRunIds: item.input.gateRunIds,
            createdAt: timestamp,
          })
          .run();
      });
      traceWrite(context, "preview", stored.id, "preview");
    }
    const value = readSnapshot(tx, projectId, stored.id);
    return isFailure(value) ? value : domainSuccess(value.value, [], { reused });
  });
}

export function getDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return readSnapshot(db, projectId, timelineId.trim());
}

export function listDeliveryTimelines(
  db: TimelineDb,
  context: OperationContext,
): DomainResult<DeliveryTimeline[]> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess(
    db
      .select()
      .from(deliveryTimelines)
      .where(eq(deliveryTimelines.projectId, projectId))
      .orderBy(asc(deliveryTimelines.createdAt), asc(deliveryTimelines.id))
      .all(),
  );
}

function markStale(
  db: TimelineDb,
  context: OperationContext,
  timeline: DeliveryTimeline,
  reason: string,
): DomainFailure {
  const timestamp = now();
  db.update(deliveryTimelines)
    .set({ status: "stale", errorCode: "timeline_stale", updatedAt: timestamp })
    .where(
      and(
        eq(deliveryTimelines.projectId, timeline.projectId),
        eq(deliveryTimelines.id, timeline.id),
        eq(deliveryTimelines.status, timeline.status),
      ),
    )
    .run();
  traceWrite(context, "mark_stale", timeline.id, "stale");
  return domainFailure("invalid_transition", "Delivery timeline inputs changed", {
    details: { reason: "timeline_stale", detail: reason },
  });
}

export function startDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId) {
    return domainFailure("invalid_input", "projectId and taskId are required");
  }
  return withTransaction(db, (tx) => {
    const snapshot = readSnapshot(tx, projectId, timelineId.trim());
    if (isFailure(snapshot)) return snapshot;
    if (snapshot.value.stale) {
      return markStale(
        tx,
        context,
        snapshot.value.timeline,
        snapshot.value.staleReason ?? "source changed",
      );
    }
    const current = snapshot.value.timeline;
    if (["queued", "running", "succeeded"].includes(current.status)) {
      if (current.taskId !== normalizedTaskId) {
        return domainFailure("already_exists", "Delivery timeline already belongs to another task");
      }
      return domainSuccess(snapshot.value, [], { reused: true });
    }
    if (current.status !== "preview") {
      return domainFailure("invalid_transition", `${current.status} timeline cannot start`);
    }
    const transition = tx
      .update(deliveryTimelines)
      .set({ status: "queued", taskId: normalizedTaskId, errorCode: null, updatedAt: now() })
      .where(
        and(
          eq(deliveryTimelines.projectId, projectId),
          eq(deliveryTimelines.id, current.id),
          eq(deliveryTimelines.status, "preview"),
        ),
      )
      .run();
    if (transition.changes !== 1) {
      const concurrent = readSnapshot(tx, projectId, current.id);
      if (
        !isFailure(concurrent) &&
        ["queued", "running", "succeeded"].includes(concurrent.value.timeline.status) &&
        concurrent.value.timeline.taskId === normalizedTaskId
      ) {
        return domainSuccess(concurrent.value, [], { reused: true });
      }
      return domainFailure("version_conflict", "Delivery timeline changed while starting", {
        retryable: true,
      });
    }
    traceWrite(context, "start", current.id, "queued");
    return readSnapshot(tx, projectId, current.id);
  });
}

export function readDeliveryTimelineForWorker(
  db: TimelineDb,
  projectId: string,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineWorkerRead> {
  const normalizedProjectId = required(projectId);
  const normalizedTaskId = required(taskId);
  if (!normalizedProjectId || !normalizedTaskId) {
    return domainFailure("invalid_input", "projectId and taskId are required");
  }
  const snapshot = readSnapshot(db, normalizedProjectId, timelineId.trim());
  if (isFailure(snapshot)) return snapshot;
  if (snapshot.value.stale) {
    return domainFailure("invalid_transition", "Delivery timeline inputs changed", {
      details: { reason: "timeline_stale", detail: snapshot.value.staleReason },
    });
  }
  if (!["queued", "running"].includes(snapshot.value.timeline.status)) {
    return domainFailure("invalid_transition", "Delivery timeline is not runnable");
  }
  if (snapshot.value.timeline.taskId !== normalizedTaskId) {
    return domainFailure("invalid_relation", "Task does not own the delivery timeline");
  }
  return domainSuccess({ ...snapshot.value, taskId: normalizedTaskId });
}

function workerTransition(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
  from: DeliveryTimelineStatus[],
  to: DeliveryTimelineStatus,
  values: Partial<typeof deliveryTimelines.$inferInsert> = {},
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  const snapshot = readSnapshot(db, projectId, timelineId.trim());
  if (isFailure(snapshot)) return snapshot;
  const current = snapshot.value.timeline;
  if (snapshot.value.stale) {
    return markStale(db, context, current, snapshot.value.staleReason ?? "source changed");
  }
  if (current.taskId !== normalizedTaskId) {
    return domainFailure("invalid_relation", "Task does not own the delivery timeline");
  }
  if (current.status === to) return readSnapshot(db, projectId, current.id);
  if (!from.includes(current.status as DeliveryTimelineStatus)) {
    return domainFailure("invalid_transition", `${current.status} timeline cannot become ${to}`);
  }
  const transition = db
    .update(deliveryTimelines)
    .set({ ...values, status: to, updatedAt: now() })
    .where(
      and(
        eq(deliveryTimelines.projectId, projectId),
        eq(deliveryTimelines.id, current.id),
        eq(deliveryTimelines.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedTimeline(db, projectId, current.id);
    if (concurrent?.status === to && concurrent.taskId === normalizedTaskId) {
      return readSnapshot(db, projectId, current.id);
    }
    return domainFailure("version_conflict", "Delivery timeline changed during worker transition", {
      retryable: true,
    });
  }
  traceWrite(context, to, current.id, to);
  return readSnapshot(db, projectId, current.id);
}

export function markDeliveryTimelineRunning(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  return workerTransition(db, context, timelineId, taskId, ["queued"], "running", {
    startedAt: now(),
  });
}

export function completeDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
  outputCandidateId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const candidateId = required(outputCandidateId);
  if (!projectId || !candidateId) {
    return domainFailure("invalid_input", "projectId and outputCandidateId are required");
  }
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.projectId, projectId), eq(mediaCandidates.id, candidateId)))
    .get();
  if (
    !candidate ||
    candidate.targetKind !== "delivery_timeline" ||
    candidate.targetId !== timelineId.trim() ||
    candidate.mediaKind !== "video_composite" ||
    candidate.state !== "succeeded" ||
    !candidate.filePath
  ) {
    return domainFailure(
      "invalid_relation",
      "Output candidate is not a completed timeline composite",
    );
  }
  return workerTransition(db, context, timelineId, taskId, ["running"], "succeeded", {
    outputCandidateId: candidate.id,
    errorCode: null,
    completedAt: now(),
  });
}

export function failDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
  errorCode: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const normalizedError = required(errorCode);
  if (!normalizedError) return domainFailure("invalid_input", "errorCode is required");
  return workerTransition(db, context, timelineId, taskId, ["queued", "running"], "failed", {
    outputCandidateId: null,
    errorCode: normalizedError,
    completedAt: now(),
  });
}

export function cancelDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = ownedTimeline(db, projectId, timelineId.trim());
  if (!current) return domainFailure("not_found", "Delivery timeline not found");
  if (current.status === "cancelled") return readSnapshot(db, projectId, current.id);
  if (!["preview", "queued", "running", "failed"].includes(current.status)) {
    return domainFailure("invalid_transition", `${current.status} timeline cannot be cancelled`);
  }
  const transition = db
    .update(deliveryTimelines)
    .set({
      status: "cancelled",
      outputCandidateId: null,
      errorCode: "cancelled",
      updatedAt: now(),
      completedAt: now(),
    })
    .where(
      and(
        eq(deliveryTimelines.projectId, projectId),
        eq(deliveryTimelines.id, current.id),
        eq(deliveryTimelines.status, current.status),
      ),
    )
    .run();
  if (transition.changes !== 1) {
    const concurrent = ownedTimeline(db, projectId, current.id);
    if (concurrent?.status === "cancelled") return readSnapshot(db, projectId, current.id);
    return domainFailure("version_conflict", "Delivery timeline changed while cancelling", {
      retryable: true,
    });
  }
  traceWrite(context, "cancel", current.id, "cancelled");
  return readSnapshot(db, projectId, current.id);
}

export function retryDeliveryTimeline(
  db: TimelineDb,
  context: OperationContext,
  timelineId: string,
  taskId: string,
): DomainResult<DeliveryTimelineSnapshot> {
  const projectId = projectIdFrom(context);
  const normalizedTaskId = required(taskId);
  if (!projectId || !normalizedTaskId)
    return domainFailure("invalid_input", "projectId and taskId are required");
  return withTransaction(db, (tx) => {
    const snapshot = readSnapshot(tx, projectId, timelineId.trim());
    if (isFailure(snapshot)) return snapshot;
    if (snapshot.value.stale) {
      return markStale(
        tx,
        context,
        snapshot.value.timeline,
        snapshot.value.staleReason ?? "source changed",
      );
    }
    const current = snapshot.value.timeline;
    if (current.status === "queued" && current.taskId === normalizedTaskId) {
      return domainSuccess(snapshot.value, [], { reused: true });
    }
    if (!["failed", "cancelled"].includes(current.status)) {
      return domainFailure("invalid_transition", `${current.status} timeline cannot retry`);
    }
    const transition = tx
      .update(deliveryTimelines)
      .set({
        status: "queued",
        taskId: normalizedTaskId,
        outputCandidateId: null,
        errorCode: null,
        startedAt: null,
        completedAt: null,
        updatedAt: now(),
      })
      .where(
        and(
          eq(deliveryTimelines.projectId, projectId),
          eq(deliveryTimelines.id, current.id),
          eq(deliveryTimelines.status, current.status),
        ),
      )
      .run();
    if (transition.changes !== 1) {
      const concurrent = ownedTimeline(tx, projectId, current.id);
      if (concurrent?.status === "queued" && concurrent.taskId === normalizedTaskId) {
        const reused = readSnapshot(tx, projectId, current.id);
        return isFailure(reused) ? reused : domainSuccess(reused.value, [], { reused: true });
      }
      return domainFailure("version_conflict", "Delivery timeline changed while retrying", {
        retryable: true,
      });
    }
    traceWrite(context, "retry", current.id, "queued");
    return readSnapshot(tx, projectId, current.id);
  });
}
