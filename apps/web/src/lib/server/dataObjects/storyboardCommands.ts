import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq, inArray } from "drizzle-orm";
import { deleteStoryboardRows } from "../mediaMutations";
import {
  type StoryboardEditPatch,
  applyStoryboardEdit,
  replaceStoryboardAssets,
  writeEpisodeStoryboardRows,
} from "../storyboardWrite";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

type Ref = { assetId: string; assetKind: "asset" | "derived_asset" };
type RelationDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;
type TransactionalRelationDb = RelationDb & {
  transaction<T>(callback: (tx: RelationDb) => T): T;
};

/**
 * Plan projection writer. It intentionally accepts an ambient transaction
 * relation DB so the projector can save one episode revision around all rows.
 * Generated paths/candidates are left untouched on updates unless the caller
 * explicitly supplies a reset patch.
 */
export function upsertProjectedStoryboard(
  db: RelationDb,
  input: typeof storyboards.$inferInsert,
  resetGenerated: boolean,
) {
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, input.id)))
    .get();
  if (!current) {
    db.insert(storyboards).values(input).run();
    return { created: true, changed: true };
  }
  const { id: _id, projectId: _projectId, createdAt: _createdAt, ...patch } = input;
  const resetPatch = resetGenerated
    ? {
        imagePath: null,
        generationState: "idle",
        failureReason: null,
        audioPath: null,
        audioState: "idle",
        audioError: null,
      }
    : {};
  const next = { ...patch, ...resetPatch };
  if (
    Object.entries(next).every(
      ([key, value]) =>
        JSON.stringify((current as Record<string, unknown>)[key]) === JSON.stringify(value),
    )
  ) {
    return { created: false, changed: false };
  }
  db.update(storyboards)
    .set(next)
    .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, input.id)))
    .run();
  return { created: false, changed: true };
}

export function replaceProjectedStoryboardAssets(
  db: RelationDb,
  projectId: string,
  storyboardId: string,
  refs: Array<{ assetId: string; assetKind: "asset" | "derived_asset" }>,
) {
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(storyboardAssets.order)
    .all();
  if (JSON.stringify(current) === JSON.stringify(refs)) return false;
  db.delete(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .run();
  for (const [order, ref] of refs.entries()) {
    db.insert(storyboardAssets)
      .values({
        id: newId("sba"),
        projectId,
        storyboardId,
        assetId: ref.assetId,
        assetKind: ref.assetKind,
        order,
      })
      .run();
  }
  return true;
}

/** Detach retired projection rows while preserving their media candidates. */
export function detachProjectedStoryboards(
  db: RelationDb,
  projectId: string,
  storyboardIds: string[],
) {
  if (storyboardIds.length === 0) return;
  db.delete(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        inArray(storyboardAssets.storyboardId, storyboardIds),
      ),
    )
    .run();
  db.update(storyboards)
    .set({ trackId: null, relatedAssetIds: [], updatedAt: now() })
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, storyboardIds)))
    .run();
}

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

export function createStoryboard(
  db: RelationDb,
  context: OperationContext,
  input: Partial<typeof storyboards.$inferInsert> & { order: number },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (
    input.scriptEpisodeId &&
    !db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.scriptEpisodeId)),
      )
      .get()
  )
    return domainFailure("invalid_relation", "Episode does not belong to project");
  if (
    input.trackId &&
    !db
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, input.trackId)))
      .get()
  )
    return domainFailure("invalid_relation", "Track does not belong to project");
  if (
    input.relatedAssetIds?.some(
      (id) =>
        !db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
          .get(),
    )
  )
    return domainFailure("invalid_relation", "Related asset does not belong to project");
  const row = {
    id: input.id ?? newId("stb"),
    projectId,
    scriptEpisodeId: input.scriptEpisodeId ?? null,
    episode: input.episode ?? 1,
    sceneNo: input.sceneNo ?? 0,
    order: input.order,
    durationSec: input.durationSec ?? 3,
    trackId: input.trackId ?? null,
    visualPrompt: input.visualPrompt ?? "",
    videoDesc: input.videoDesc ?? {},
    relatedAssetIds: input.relatedAssetIds ?? [],
    imagePath: input.imagePath ?? null,
    needsImageGeneration: input.needsImageGeneration ?? true,
    generationState: input.generationState ?? "idle",
    failureReason: input.failureReason ?? null,
    retries: input.retries ?? [],
    subtitle: input.subtitle ?? "",
    audioPath: input.audioPath ?? null,
    audioState: input.audioState ?? "idle",
    audioError: input.audioError ?? null,
    createdAt: input.createdAt ?? now(),
    updatedAt: input.updatedAt ?? now(),
  };
  db.insert(storyboards).values(row).run();
  return domainSuccess(row, [projectChange("storyboards", { projectId, objectId: row.id })]);
}

function validate(db: RelationDb, projectId: string, storyboardId: string, refs: Ref[]) {
  const board = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!board) return domainFailure("not_found", "Storyboard not found");
  for (const ref of refs) {
    const table = ref.assetKind === "asset" ? assets : derivedAssets;
    if (
      !db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.projectId, projectId), eq(table.id, ref.assetId)))
        .get()
    )
      return domainFailure("invalid_relation", `Invalid ${ref.assetKind} reference`);
  }
  return null;
}

export function replaceStoryboardAssetRefs(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  refs: Ref[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return withRelationTransaction(db, (tx) => {
    const invalid = validate(tx, projectId, storyboardId, refs);
    if (invalid) return invalid;
    const unique = refs.filter(
      (ref, index) =>
        refs.findIndex(
          (candidate) => candidate.assetId === ref.assetId && candidate.assetKind === ref.assetKind,
        ) === index,
    );
    replaceStoryboardAssets(tx, projectId, storyboardId, unique);
    tx.update(storyboards)
      .set({ relatedAssetIds: unique.map((ref) => ref.assetId) })
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
      .run();
    return domainSuccess({ count: unique.length, refs: unique }, [
      projectChange("storyboards", { projectId, objectId: storyboardId }),
    ]);
  });
}

function withRelationTransaction<T>(db: RelationDb, callback: (tx: RelationDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalRelationDb).transaction(callback);
  }
  // Canvas and batch storyboard writes already provide an ambient transaction.
  return callback(db);
}

export function linkStoryboardAsset(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  ref: Ref,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(storyboardAssets.order)
    .all() as Ref[];
  return replaceStoryboardAssetRefs(db, context, storyboardId, [...current, ref]);
}

export function unlinkStoryboardAsset(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  ref: Ref,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(storyboardAssets.order)
    .all() as Ref[];
  return replaceStoryboardAssetRefs(
    db,
    context,
    storyboardId,
    current.filter((item) => item.assetId !== ref.assetId || item.assetKind !== ref.assetKind),
  );
}

export function writeStoryboards(
  db: MarkArtLandDb,
  context: OperationContext,
  episode: { id: string; episode: number },
  rows: Record<string, unknown>[],
  replace: boolean,
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = writeEpisodeStoryboardRows(db, projectId, episode, rows, { replace }, taskCenter);
  if ("error" in result) return domainFailure("invalid_relation", result.error);
  return domainSuccess(result, [
    projectChange("storyboards", { projectId, scriptEpisodeId: episode.id }),
  ]);
}

export function editStoryboard(
  db: MarkArtLandDb,
  context: OperationContext,
  storyboardId: string,
  patch: StoryboardEditPatch,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = applyStoryboardEdit(db, projectId, storyboardId, patch);
  if ("error" in result) return domainFailure("not_found", result.error);
  return domainSuccess(result.storyboard, [
    projectChange("storyboards", { projectId, objectId: storyboardId }),
  ]);
}

export function deleteStoryboards(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess({ count: deleteStoryboardRows(db, projectId, ids, taskCenter) }, [
    projectChange("storyboards", { projectId }),
  ]);
}

export interface RestorableStoryboardRow {
  id: string;
  episode: number;
  sceneNo: number;
  order: number;
  durationSec: number;
  trackId: string | null;
  visualPrompt: string;
  videoDesc: Record<string, unknown>;
  relatedAssetIds: string[];
  subtitle: string;
}

export interface RestorableStoryboardAssetRow {
  id: string;
  storyboardId: string;
  assetId: string;
  assetKind: string;
  order: number;
}

/**
 * Restore authored storyboard state inside an ambient episode-revision
 * transaction. Generated paths and worker state are intentionally reset; the
 * revision serializer never supplies them.
 */
export function restoreEpisodeStoryboards(
  db: RelationDb,
  context: OperationContext,
  episodeId: string,
  rows: RestorableStoryboardRow[],
  assetRows: RestorableStoryboardAssetRow[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return domainFailure("not_found", "Episode not found");
  const ids = new Set(rows.map((row) => row.id));
  if (ids.size !== rows.length || assetRows.some((row) => !ids.has(row.storyboardId))) {
    return domainFailure("invalid_relation", "Snapshot storyboard relations are invalid");
  }

  const current = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .all();
  const currentIds = current.map((row) => row.id);
  if (currentIds.length > 0) {
    db.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          inArray(storyboardAssets.storyboardId, currentIds),
        ),
      )
      .run();
    db.delete(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, currentIds)))
      .run();
  }
  const timestamp = now();
  for (const row of rows) {
    db.insert(storyboards)
      .values({
        ...row,
        projectId,
        scriptEpisodeId: episodeId,
        imagePath: null,
        needsImageGeneration: true,
        generationState: "idle",
        failureReason: null,
        retries: [],
        audioPath: null,
        audioState: "idle",
        audioError: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }
  for (const row of assetRows)
    db.insert(storyboardAssets)
      .values({ ...row, projectId })
      .run();
  return domainSuccess({ count: rows.length }, [
    projectChange("storyboards", { projectId, scriptEpisodeId: episodeId }),
  ]);
}
