/**
 * Media reference counting and deferred GC owner (T-E02-F06-010; D-015/D-023).
 *
 * Aggregates every reference to a `media_asset_versions` row — generation
 * request inputs, non-deleted generation request outputs, active memberships
 * (visibility occupies a version) and provider upload-cache hits by hash — and
 * hands only versions with zero references past the retention window to the
 * Data Root deletion owner.
 *
 * Hard boundaries (D-015/D-023):
 * - This owner never unlinks files directly. Deletion always goes through the
 *   injected `discard` callback; the default adapter delegates to
 *   `discardStoredFile(ref)` from `../storage` (single-argument signature — it
 *   resolves the dataRef against the Data Root itself).
 * - Deleting a creation session/thread never deletes bytes here: soft deletion
 *   only ends memberships, and only expired removed memberships make a version
 *   collectible.
 * - Versions with any live reference or a provider cache hit are untouched.
 *
 * The default discarder is loaded through a lazy dynamic import so this module
 * stays decoupled from the storage layer (no static cycle) and tests can
 * always inject a fake instead of touching the filesystem. The storage import
 * chain (storage.ts → outboundPolicy / resourceBudget / @markartland/db)
 * contains no Next-only modules, so the lazy default also stays safe under
 * vitest; API routes may still assemble their own discarder explicitly.
 */

import type { MarkArtLandDb } from "@markartland/db";
import {
  generationRequestOutputs,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, eq, sql } from "drizzle-orm";

/** Default retention window; override per call via `options.retentionMs`. */
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Data Root delete callback. Must discard the stored bytes behind `dataRef`
 * (or accept the loss of one orphaned file); the database rows are only
 * removed after this resolves without throwing.
 */
export type MediaVersionDiscarder = (
  db: MarkArtLandDb,
  dataRef: string,
  versionId: string,
) => Promise<void> | void;

export interface MediaVersionGcOptions {
  /** Retention window in ms for removed memberships and unused uploads. */
  retentionMs?: number;
  /** Evaluation clock; defaults to `Date.now()`. */
  now?: number;
  /** Data Root delete callback; defaults to storage `discardStoredFile(ref)`. */
  discard?: MediaVersionDiscarder;
  /** Maximum versions discarded per call; defaults to no limit. */
  maxBatch?: number;
}

export interface MediaVersionGcCandidate {
  id: string;
  dataRef: string;
  sha256: string;
  byteLength: number;
  /** Latest membership removal time; null for versions that never had a membership. */
  removedAt: number | null;
}

export interface MediaVersionGcReport {
  /** Total `media_asset_versions` rows examined. */
  scanned: number;
  /** Zero-reference versions past retention that this call processed. */
  eligible: MediaVersionGcCandidate[];
  /** Versions whose bytes were discarded and DB rows removed. */
  discarded: Array<{ id: string; dataRef: string }>;
  /**
   * Versions whose discard callback threw; the DB rows survive, so the next
   * call naturally retries them. Surfaced here as the audit trail.
   */
  failed: Array<{ id: string; dataRef: string; error: string }>;
}

export interface MediaVersionGcPreview {
  scanned: number;
  eligible: MediaVersionGcCandidate[];
}

async function defaultDiscard(
  _db: MarkArtLandDb,
  dataRef: string,
  _versionId: string,
): Promise<void> {
  const { discardStoredFile } = await import("../storage");
  discardStoredFile(dataRef);
}

/**
 * Read-only sweep: aggregate zero-reference candidates and apply the retention
 * rule — either every membership is removed and the latest removal is older
 * than the retention window, or the version never had a membership and its
 * `createdAt` is older than the window.
 */
function collectCandidates(
  db: MarkArtLandDb,
  retentionMs: number,
  now: number,
): MediaVersionGcCandidate[] {
  const cutoff = now - retentionMs;
  // Note: inside `sql` fragments used as SELECT fields drizzle renders column
  // refs unqualified, which would resolve against the subquery's own alias —
  // so the outer table is referenced by its physical name below.
  const rows = db
    .select({
      id: mediaAssetVersions.id,
      dataRef: mediaAssetVersions.dataRef,
      sha256: mediaAssetVersions.sha256,
      byteLength: mediaAssetVersions.byteLength,
      createdAt: mediaAssetVersions.createdAt,
      hasMembership: sql<number>`exists (
        select 1 from media_asset_memberships m
        where m.media_version_id = media_asset_versions.id
      )`,
      lastRemovedAt: sql<number | null>`(
        select max(m.removed_at) from media_asset_memberships m
        where m.media_version_id = media_asset_versions.id
      )`,
    })
    .from(mediaAssetVersions)
    .where(
      sql`
        not exists (
          select 1 from generation_request_inputs i
          where i.media_version_id = media_asset_versions.id
        )
        and not exists (
          select 1 from generation_request_outputs o
          where o.media_version_id = media_asset_versions.id and o.state <> 'deleted'
        )
        and not exists (
          select 1 from media_asset_memberships a
          where a.media_version_id = media_asset_versions.id and a.state = 'active'
        )
        and not exists (
          select 1 from provider_file_references p
          where p.sha256 = media_asset_versions.sha256
        )
      `,
    )
    .orderBy(mediaAssetVersions.createdAt, mediaAssetVersions.id)
    .all();

  return rows
    .filter((row) =>
      row.hasMembership
        ? row.lastRemovedAt !== null && row.lastRemovedAt <= cutoff
        : row.createdAt <= cutoff,
    )
    .map((row) => ({
      id: row.id,
      dataRef: row.dataRef,
      sha256: row.sha256,
      byteLength: row.byteLength,
      removedAt: row.lastRemovedAt,
    }));
}

function countVersions(db: MarkArtLandDb): number {
  const row = db.select({ total: sql<number>`count(*)` }).from(mediaAssetVersions).get();
  return row?.total ?? 0;
}

function resolveRetentionClock(options?: MediaVersionGcOptions): {
  retentionMs: number;
  now: number;
} {
  return {
    retentionMs: options?.retentionMs ?? DEFAULT_RETENTION_MS,
    now: options?.now ?? Date.now(),
  };
}

function limitBatch<T>(candidates: T[], maxBatch: number | undefined): T[] {
  return maxBatch === undefined ? candidates : candidates.slice(0, Math.max(0, maxBatch));
}

/** Read-only preview of collectible versions; deletes nothing. */
export function previewGarbageMediaVersions(
  db: MarkArtLandDb,
  options?: MediaVersionGcOptions,
): MediaVersionGcPreview {
  const { retentionMs, now } = resolveRetentionClock(options);
  return {
    scanned: countVersions(db),
    eligible: limitBatch(collectCandidates(db, retentionMs, now), options?.maxBatch),
  };
}

/**
 * Collect zero-reference, past-retention media versions: hand each candidate
 * to the discarder first, and only after it succeeds remove the DB rows — in
 * one transaction, clear dangling pointers of 'deleted' outputs (not a
 * reference per D-025, but its RESTRICT FK pins the version row), delete the
 * memberships (FK restricts the version row otherwise), then delete the
 * version row. A throwing discarder records the candidate as failed and leaves
 * every row in place, so the next call retries it naturally.
 */
export async function collectGarbageMediaVersions(
  db: MarkArtLandDb,
  options?: MediaVersionGcOptions,
): Promise<MediaVersionGcReport> {
  const { retentionMs, now } = resolveRetentionClock(options);
  const scanned = countVersions(db);
  const eligible = limitBatch(collectCandidates(db, retentionMs, now), options?.maxBatch);
  const discard = options?.discard ?? defaultDiscard;
  const discarded: Array<{ id: string; dataRef: string }> = [];
  const failed: Array<{ id: string; dataRef: string; error: string }> = [];

  for (const candidate of eligible) {
    try {
      await discard(db, candidate.dataRef, candidate.id);
      db.transaction((tx) => {
        // A 'deleted' output is not a reference (D-025), but its RESTRICT
        // foreign key would pin the version row forever; clear the dangling
        // pointer and keep the audit row. Eligibility guarantees no other
        // output state still points at this version.
        tx.update(generationRequestOutputs)
          .set({ mediaVersionId: null })
          .where(
            and(
              eq(generationRequestOutputs.mediaVersionId, candidate.id),
              eq(generationRequestOutputs.state, "deleted"),
            ),
          )
          .run();
        tx.delete(mediaAssetMemberships)
          .where(eq(mediaAssetMemberships.mediaVersionId, candidate.id))
          .run();
        tx.delete(mediaAssetVersions).where(eq(mediaAssetVersions.id, candidate.id)).run();
      });
      discarded.push({ id: candidate.id, dataRef: candidate.dataRef });
    } catch (error) {
      failed.push({
        id: candidate.id,
        dataRef: candidate.dataRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { scanned, eligible, discarded, failed };
}
