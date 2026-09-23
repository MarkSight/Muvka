/**
 * Canonical storyboard-row write path. Two clearly separated operations:
 *
 *  - {@link writeEpisodeStoryboardRows} — a FULL-SET refresh. Replaces the
 *    episode's whole storyboard set in one go (delete-all-by-episode → insert),
 *    so re-extracting a shorter/renumbered table can never leave the previous
 *    run's non-overlapping-slot rows behind. This is the bug the upsert-by-slot
 *    default used to cause: stale shots lingering after a re-extraction.
 *  - {@link applyStoryboardEdit} — a single-row, in-place edit that stays within
 *    the current set and never touches sibling rows.
 *
 * {@link shouldReplaceStoryboardSet} encodes the contract: a rows write whose
 * rows carry no ids is a fresh full set (replace); rows carrying ids are a
 * targeted upsert (no delete-all). Asset-link/catalog helpers live here too so
 * every caller resolves and validates references the same way.
 */

import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  storyboardAssets,
  storyboards,
} from "@markartland/db";
import {
  type AssetMentionCatalogItem,
  type CameraMovement,
  type MotionRegion,
  type ShotSize,
  type StoryboardBlocking,
  StoryboardBlockingSchema,
  type VideoDesc,
  newId,
  normalizeStoryboardInput,
  now,
  resolveStoryboardAssetRefs,
} from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import {
  checkEpisodeRevisionVersion,
  snapshotEpisodeBeforeMutation,
} from "./episodeRevisionSnapshot";
import { deleteStoryboardRows } from "./mediaMutations";
import { upsertStoryboardRowBySlot } from "./storyboardsMaintenance";
import { buildEpisodeTracks } from "./trackBuild";

type AssetRef = { assetId: string; assetKind: "asset" | "derived_asset" };
type StoryboardRelationDb = Pick<MarkArtLandDb, "select" | "insert" | "update" | "delete">;
type TransactionalStoryboardRelationDb = StoryboardRelationDb & {
  transaction<T>(callback: (tx: StoryboardRelationDb) => T): T;
};

/** The asset catalog (base + derived) used to resolve storyboard references. */
export function assetMentionCatalog(
  db: StoryboardRelationDb,
  projectId: string,
): AssetMentionCatalogItem[] {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  return [
    ...base.map((row) => ({
      assetId: row.id,
      assetKind: "asset" as const,
      name: row.name,
      type: row.type,
    })),
    ...derived.map((row) => ({
      assetId: row.id,
      assetKind: "derived_asset" as const,
      name: row.name,
      type: baseById.get(row.baseAssetId)?.type ?? "character",
    })),
  ];
}

/** Whether a row declares asset references (so its links should be rewritten). */
export function rowCarriesAssetRefs(row: Record<string, unknown>): boolean {
  if (
    row.assetRefs !== undefined ||
    row.assetIds !== undefined ||
    row.relatedAssetIds !== undefined ||
    row.associateAssetsIds !== undefined ||
    row.associatedAssetsIds !== undefined ||
    row.assets !== undefined
  ) {
    return true;
  }
  return [row.visualPrompt, row.prompt, row.videoDesc].some(
    (value) => typeof value === "string" && value.includes("@[asset:"),
  );
}

/** Returns the ids of refs not present in the catalog (empty = all valid). */
export function validateAssetRefs(refs: AssetRef[], catalog: AssetMentionCatalogItem[]): string[] {
  return refs
    .filter(
      (ref) =>
        !catalog.some((item) => item.assetId === ref.assetId && item.assetKind === ref.assetKind),
    )
    .map((ref) => `${ref.assetKind}:${ref.assetId}`);
}

/** Replace a storyboard row's ordered asset references. */
export function replaceStoryboardAssets(
  db: StoryboardRelationDb,
  projectId: string,
  storyboardId: string,
  refs: AssetRef[],
): void {
  withStoryboardRelationTransaction(db, (tx) => {
    tx.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          eq(storyboardAssets.storyboardId, storyboardId),
        ),
      )
      .run();
    for (const [order, ref] of refs.entries()) {
      tx.insert(storyboardAssets)
        .values({
          id: newId("sba"),
          projectId,
          storyboardId,
          assetId: ref.assetId,
          assetKind: ref.assetKind,
          order,
        })
        .onConflictDoNothing()
        .run();
    }
  });
}

function withStoryboardRelationTransaction<T>(
  db: StoryboardRelationDb,
  callback: (tx: StoryboardRelationDb) => T,
): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalStoryboardRelationDb).transaction(callback);
  }
  // Batch storyboard writes already provide an ambient SQLite transaction.
  return callback(db);
}

/**
 * A rows write replaces the episode's whole set when explicitly asked
 * (`op === "replace"`) OR when none of the rows carry an id — an id-less batch
 * is a freshly authored full table, so keeping stale rows around is never
 * intended. Rows that carry ids are a targeted edit and must not wipe siblings.
 */
export function shouldReplaceStoryboardSet(op: string, rows: Record<string, unknown>[]): boolean {
  if (op === "replace") return true;
  return rows.length > 0 && rows.every((row) => typeof row.id !== "string");
}

export interface WriteEpisodeStoryboardRowsResult {
  ok: true;
  scriptEpisodeId: string;
  storyboardIds: string[];
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function samePreparedStoryboardSet(
  db: StoryboardRelationDb,
  projectId: string,
  episodeId: string,
  episodeNumber: number,
  preparedRows: {
    row: Record<string, unknown>;
    normalized: ReturnType<typeof normalizeStoryboardInput>;
    shouldReplaceRefs: boolean;
    refs: AssetRef[];
    blocking: StoryboardBlocking;
  }[],
  replacesWholeSet: boolean,
): string[] | null {
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .all();
  if (current.length !== preparedRows.length) return null;
  const ids: string[] = [];
  for (const prepared of preparedRows) {
    const row =
      (typeof prepared.row.id === "string"
        ? current.find((candidate) => candidate.id === prepared.row.id)
        : current.find(
            (candidate) =>
              candidate.sceneNo === prepared.normalized.sceneNo &&
              candidate.order === prepared.normalized.order,
          )) ?? null;
    if (
      !row ||
      row.episode !== episodeNumber ||
      row.sceneNo !== prepared.normalized.sceneNo ||
      row.order !== prepared.normalized.order ||
      row.durationSec !== prepared.normalized.durationSec ||
      row.trackId !== prepared.normalized.trackId ||
      row.visualPrompt !== prepared.normalized.visualPrompt ||
      !sameJson(row.videoDesc, prepared.normalized.videoDesc) ||
      !sameJson(row.blocking, prepared.blocking) ||
      row.subtitle !== prepared.normalized.subtitle
    ) {
      return null;
    }
    if (replacesWholeSet || prepared.shouldReplaceRefs) {
      const currentRefs = db
        .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
        .from(storyboardAssets)
        .where(
          and(eq(storyboardAssets.projectId, projectId), eq(storyboardAssets.storyboardId, row.id)),
        )
        .orderBy(storyboardAssets.order)
        .all();
      if (!sameJson(currentRefs, prepared.refs)) return null;
    }
    ids.push(row.id);
  }
  return ids;
}

/**
 * Write a batch of storyboard rows for one episode. When `replace`, the
 * episode's existing rows (and their cascaded asset/track/candidate links) are
 * cleared first, guaranteeing no leftover from a previous extraction.
 */
export function writeEpisodeStoryboardRows(
  db: MarkArtLandDb,
  projectId: string,
  episode: { id: string; episode: number },
  rows: Record<string, unknown>[],
  opts: {
    replace: boolean;
    expectedVersion?: number;
    validateRows?: (
      db: StoryboardRelationDb,
      rows: readonly Record<string, unknown>[],
    ) => string | null;
  },
  taskCenter?: TaskCenter,
): WriteEpisodeStoryboardRowsResult | { error: string } {
  const timestamp = now();
  const catalog = assetMentionCatalog(db, projectId);
  const preparedRows: {
    row: Record<string, unknown>;
    normalized: ReturnType<typeof normalizeStoryboardInput>;
    shouldReplaceRefs: boolean;
    refs: AssetRef[];
    blocking: StoryboardBlocking;
  }[] = [];

  // Validate and normalize the entire replacement before its existing rows are
  // touched. A malformed asset mention is a recoverable input error, never a
  // reason to cascade-delete the episode's usable storyboards and tracks.
  for (const [i, row] of rows.entries()) {
    const normalized = normalizeStoryboardInput(row, i);
    const shouldReplaceRefs = rowCarriesAssetRefs(row);
    const resolved = shouldReplaceRefs
      ? resolveStoryboardAssetRefs(row, catalog)
      : { refs: [], unresolved: [] };
    const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));
    const blocking = StoryboardBlockingSchema.safeParse(row.blocking ?? {});
    if (!blocking.success) return { error: "Invalid storyboard blocking" };
    const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
    if (invalid.length > 0) {
      return { error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}` };
    }
    preparedRows.push({ row, normalized, shouldReplaceRefs, refs, blocking: blocking.data });
  }

  return db.transaction((tx) => {
    // Drizzle exposes the same query surface on a transaction, but its
    // transaction type deliberately omits the root client's `$client` field.
    // The command owners below only use that shared query surface.
    const transactionalDb = tx as unknown as MarkArtLandDb;
    const rowValidationError = opts.validateRows?.(
      tx,
      preparedRows.map((prepared) => prepared.row),
    );
    if (rowValidationError) return { error: rowValidationError };
    if (opts.replace) {
      const unchangedIds = samePreparedStoryboardSet(
        tx,
        projectId,
        episode.id,
        episode.episode,
        preparedRows,
        opts.replace,
      );
      if (unchangedIds) {
        const checked = checkEpisodeRevisionVersion(
          tx,
          projectId,
          episode.id,
          opts.expectedVersion,
        );
        if (!checked.ok) return { error: checked.message };
        return { ok: true, scriptEpisodeId: episode.id, storyboardIds: unchangedIds };
      }
      const revision = snapshotEpisodeBeforeMutation(tx, projectId, episode.id, {
        reason: "bulk_edit",
        expectedVersion: opts.expectedVersion,
      });
      if (!revision.ok) return { error: revision.message };
    }
    if (opts.replace) {
      const existing = tx
        .select({ id: storyboards.id })
        .from(storyboards)
        .where(
          and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episode.id)),
        )
        .all()
        .map((row) => row.id);
      deleteStoryboardRows(transactionalDb, projectId, existing, taskCenter);
    }

    const storyboardIds: string[] = [];
    for (const { row, normalized, shouldReplaceRefs, refs, blocking } of preparedRows) {
      const { id } = upsertStoryboardRowBySlot(transactionalDb, {
        id: typeof row.id === "string" ? row.id : undefined,
        projectId,
        scriptEpisodeId: episode.id,
        episode: episode.episode,
        sceneNo: normalized.sceneNo,
        order: normalized.order,
        durationSec: normalized.durationSec,
        trackId: normalized.trackId,
        visualPrompt: normalized.visualPrompt,
        videoDesc: normalized.videoDesc,
        blocking,
        relatedAssetIds: shouldReplaceRefs ? refs.map((r) => r.assetId) : undefined,
        subtitle: normalized.subtitle,
        timestamp,
      });
      if (shouldReplaceRefs) replaceStoryboardAssets(tx, projectId, id, refs);
      storyboardIds.push(id);
    }
    // Storyboards are the source of truth for video tracks (one shot → one
    // track). Project them eagerly so tracks are ready the moment the shots are,
    // with no manual "build tracks" step. Idempotent: a `replace` cascaded its
    // old tracks away above, and re-runs only pick up newly added shots.
    buildEpisodeTracks(transactionalDb, projectId, episode.id);
    return { ok: true, scriptEpisodeId: episode.id, storyboardIds };
  });
}

/** Patch accepted by {@link applyStoryboardEdit} — every field optional. */
export interface StoryboardEditPatch {
  visualPrompt?: string;
  /** the video motion text (videoDesc.visual) */
  videoDescription?: string;
  durationSec?: number;
  sceneNo?: number;
  order?: number;
  subtitle?: string;
  trackId?: string | null;
  shotSize?: ShotSize;
  cameraMovement?: CameraMovement;
  cameraIntensity?: "low" | "medium" | "high";
  motionRegions?: MotionRegion[];
  scene?: string;
  characterAction?: string;
  emotion?: string;
  soundEffects?: string[];
  dialogue?: VideoDesc["dialogue"];
  /** when present, the row's ordered asset links are rewritten to these ids */
  associatedAssetsIds?: string[];
  /** raw input, validated against StoryboardBlockingSchema below (D-004 fail-closed) */
  blocking?: unknown;
}

/**
 * Edit ONE storyboard row in place. Merges `videoDesc` sub-fields into the
 * existing JSON (unknown keys preserved), optionally rewrites asset links, and
 * never touches other rows — this is the "update single within current set"
 * path, the counterpart to a full refresh.
 */
export function applyStoryboardEdit(
  db: MarkArtLandDb,
  projectId: string,
  storyboardId: string,
  patch: StoryboardEditPatch,
): { ok: true; storyboard: typeof storyboards.$inferSelect } | { error: string } {
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  if (!current) return { error: "Storyboard not found" };

  const videoDesc: Record<string, unknown> = { ...(current.videoDesc as Record<string, unknown>) };
  if (patch.videoDescription !== undefined) videoDesc.visual = patch.videoDescription;
  if (patch.shotSize !== undefined) videoDesc.shotSize = patch.shotSize;
  if (patch.cameraMovement !== undefined) videoDesc.cameraMovement = patch.cameraMovement;
  if (
    patch.cameraIntensity !== undefined &&
    !["low", "medium", "high"].includes(patch.cameraIntensity)
  )
    return { error: "Invalid camera intensity" };
  if (
    patch.motionRegions !== undefined &&
    (patch.motionRegions.length > 5 ||
      patch.motionRegions.some(
        (region) =>
          region.horizontal % 50 !== 0 || region.vertical % 50 !== 0 || region.proximity % 50 !== 0,
      ))
  )
    return { error: "Invalid motion regions" };
  if (patch.cameraIntensity !== undefined) videoDesc.cameraIntensity = patch.cameraIntensity;
  if (patch.motionRegions !== undefined) videoDesc.motionRegions = patch.motionRegions;
  if (patch.scene !== undefined) videoDesc.scene = patch.scene;
  if (patch.characterAction !== undefined) videoDesc.characterAction = patch.characterAction;
  if (patch.emotion !== undefined) videoDesc.emotion = patch.emotion;
  if (patch.soundEffects !== undefined) videoDesc.soundEffects = patch.soundEffects;
  if (patch.dialogue !== undefined) videoDesc.dialogue = patch.dialogue;

  let blockingUpdate: { blocking: ReturnType<typeof StoryboardBlockingSchema.parse> } | undefined;
  if (patch.blocking !== undefined) {
    const parsedBlocking = StoryboardBlockingSchema.safeParse(patch.blocking);
    if (!parsedBlocking.success) return { error: "invalid_blocking" };
    blockingUpdate = { blocking: parsedBlocking.data };
  }

  let relatedAssetIds = current.relatedAssetIds;
  if (patch.associatedAssetsIds !== undefined) {
    const catalog = assetMentionCatalog(db, projectId);
    const resolved = resolveStoryboardAssetRefs(
      { associatedAssetsIds: patch.associatedAssetsIds },
      catalog,
    );
    const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));
    const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
    if (invalid.length > 0) {
      return { error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}` };
    }
    replaceStoryboardAssets(db, projectId, storyboardId, refs);
    relatedAssetIds = refs.map((r) => r.assetId);
  }

  db.update(storyboards)
    .set({
      // This path is a manual/agent edit, never the standard authoring
      // service (which writes visualPrompt through promptGeneration.ts's own
      // writePrompt call) — always reset promptStatus so a stale "authored"
      // flag can't survive a text change made outside that pipeline.
      ...(patch.visualPrompt !== undefined
        ? { visualPrompt: patch.visualPrompt, promptStatus: "unauthored" }
        : {}),
      ...(patch.durationSec !== undefined ? { durationSec: patch.durationSec } : {}),
      ...(patch.sceneNo !== undefined ? { sceneNo: patch.sceneNo } : {}),
      ...(patch.order !== undefined ? { order: patch.order } : {}),
      ...(patch.subtitle !== undefined ? { subtitle: patch.subtitle } : {}),
      ...(patch.trackId !== undefined ? { trackId: patch.trackId } : {}),
      ...(blockingUpdate ?? {}),
      videoDesc,
      relatedAssetIds,
      updatedAt: now(),
    })
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .run();

  const updated = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  if (!updated) return { error: "Storyboard not found" };
  return { ok: true, storyboard: updated };
}
