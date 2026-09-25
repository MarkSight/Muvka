import type { MarkArtLandDb } from "@markartland/db";
import {
  creationScopes,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { ensureScopeMembership } from "./mediaVersionCommands.js";

/**
 * Media membership queries and cross-scope archival
 * (首页会话式生成与项目选择 D-008/D-014/D-023, T024).
 *
 * Visibility is a membership relation; archival creates a project
 * membership + lineage record and NEVER copies bytes. DTOs expose opaque
 * version ids and technical metadata — physical Data Root paths, provider
 * URLs and hashes-as-locations stay server-side.
 */

export type MediaAssetTab = "session" | "private" | "project";

export interface MediaVersionSummaryDto {
  id: string;
  mediaKind: string;
  mediaType: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  createdAt: number;
  sourceKind: string | null;
  /** Original upload file name; null for generated outputs (shown as fallback). */
  displayName: string | null;
}

export interface MediaVersionPage {
  items: MediaVersionSummaryDto[];
  nextCursor: string | null;
}

export function toMediaVersionSummaryDto(
  version: typeof mediaAssetVersions.$inferSelect,
  sourceKind: string | null,
): MediaVersionSummaryDto {
  return {
    id: version.id,
    mediaKind: version.mediaKind,
    mediaType: version.mediaType,
    byteLength: version.byteLength,
    width: version.width,
    height: version.height,
    durationMs: version.durationMs,
    fps: version.fps,
    hasAudioTrack: version.audioCodec !== null || version.audioSampleRateHz !== null,
    createdAt: version.createdAt,
    sourceKind,
    displayName: version.displayName,
  };
}

function decodeVersionCursor(cursor: string): { createdAt: number; id: string } | null {
  const separator = cursor.indexOf(":");
  if (separator <= 0) return null;
  const createdAt = Number(cursor.slice(0, separator));
  const id = cursor.slice(separator + 1);
  if (!Number.isSafeInteger(createdAt) || createdAt < 0 || !id) return null;
  return { createdAt, id };
}

function encodeVersionCursor(version: { createdAt: number; id: string }): string {
  return `${version.createdAt}:${version.id}`;
}

const PAGE_LIMIT_DEFAULT = 40;

/** Private tab: active memberships of the user's own private scope. */
export function listPrivateMediaVersions(
  db: MarkArtLandDb,
  input: { userId: string; cursor?: string; limit?: number; mediaKind?: string },
): MediaVersionPage {
  const limit = Math.min(Math.max(input.limit ?? PAGE_LIMIT_DEFAULT, 1), 100);
  const privateScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "private"), eq(creationScopes.ownerUserId, input.userId)))
    .get();
  if (!privateScope) return { items: [], nextCursor: null };
  return listScopeMediaVersionsPage(db, {
    scopeId: privateScope.id,
    cursor: input.cursor,
    limit,
    mediaKind: input.mediaKind,
  });
}

/** Project tab: active memberships of one authorized project scope. */
export function listProjectMediaVersions(
  db: MarkArtLandDb,
  input: { projectId: string; cursor?: string; limit?: number; mediaKind?: string },
): MediaVersionPage {
  const limit = Math.min(Math.max(input.limit ?? PAGE_LIMIT_DEFAULT, 1), 100);
  const scope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, input.projectId)))
    .get();
  if (!scope) return { items: [], nextCursor: null };
  return listScopeMediaVersionsPage(db, {
    scopeId: scope.id,
    cursor: input.cursor,
    limit,
    mediaKind: input.mediaKind,
  });
}

/** Session tab: outputs produced inside one creation thread. */
export function listThreadMediaVersions(
  db: MarkArtLandDb,
  input: { threadId: string; cursor?: string; limit?: number; mediaKind?: string },
): MediaVersionPage {
  const limit = Math.min(Math.max(input.limit ?? PAGE_LIMIT_DEFAULT, 1), 100);
  const cursorConditions = input.cursor
    ? (() => {
        const decoded = decodeVersionCursor(input.cursor);
        if (!decoded) return [];
        return [
          sql`(${mediaAssetVersions.createdAt} < ${decoded.createdAt} OR (${mediaAssetVersions.createdAt} = ${decoded.createdAt} AND ${mediaAssetVersions.id} < ${decoded.id}))`,
        ];
      })()
    : [];
  const rows = db
    .select({ version: mediaAssetVersions, sourceKind: mediaAssetMemberships.sourceKind })
    .from(generationRequestOutputs)
    .innerJoin(generationRequests, eq(generationRequests.id, generationRequestOutputs.requestId))
    .innerJoin(
      mediaAssetVersions,
      eq(mediaAssetVersions.id, generationRequestOutputs.mediaVersionId),
    )
    .leftJoin(
      mediaAssetMemberships,
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaAssetVersions.id),
        eq(mediaAssetMemberships.scopeId, generationRequests.scopeId),
      ),
    )
    .where(
      and(
        eq(generationRequests.threadId, input.threadId),
        eq(generationRequestOutputs.state, "ready"),
        ...(input.mediaKind ? [eq(mediaAssetVersions.mediaKind, input.mediaKind)] : []),
        ...cursorConditions,
      ),
    )
    .orderBy(desc(mediaAssetVersions.createdAt), desc(mediaAssetVersions.id))
    .limit(limit + 1)
    .all();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toMediaVersionSummaryDto(row.version, row.sourceKind ?? null)),
    nextCursor:
      hasMore && last
        ? encodeVersionCursor({
            createdAt: last.version.createdAt,
            id: last.version.id,
          })
        : null,
  };
}

function listScopeMediaVersionsPage(
  db: MarkArtLandDb,
  input: { scopeId: string; cursor?: string; limit: number; mediaKind?: string },
): MediaVersionPage {
  const conditions = [
    eq(mediaAssetMemberships.scopeId, input.scopeId),
    eq(mediaAssetMemberships.state, "active"),
    ...(input.mediaKind ? [eq(mediaAssetVersions.mediaKind, input.mediaKind)] : []),
  ];
  if (input.cursor) {
    const decoded = decodeVersionCursor(input.cursor);
    if (!decoded) return { items: [], nextCursor: null };
    conditions.push(
      sql`(${mediaAssetVersions.createdAt} < ${decoded.createdAt} OR (${mediaAssetVersions.createdAt} = ${decoded.createdAt} AND ${mediaAssetVersions.id} < ${decoded.id}))`,
    );
  }
  const rows = db
    .select({ version: mediaAssetVersions, sourceKind: mediaAssetMemberships.sourceKind })
    .from(mediaAssetMemberships)
    .innerJoin(mediaAssetVersions, eq(mediaAssetVersions.id, mediaAssetMemberships.mediaVersionId))
    .where(and(...conditions))
    .orderBy(desc(mediaAssetVersions.createdAt), desc(mediaAssetVersions.id))
    .limit(input.limit + 1)
    .all();
  const hasMore = rows.length > input.limit;
  const page = hasMore ? rows.slice(0, input.limit) : rows;
  const last = page[page.length - 1];
  return {
    items: page.map((row) => toMediaVersionSummaryDto(row.version, row.sourceKind)),
    nextCursor:
      hasMore && last
        ? encodeVersionCursor({
            createdAt: last.version.createdAt,
            id: last.version.id,
          })
        : null,
  };
}

// ---------------------------------------------------------------------------
// Archive preview / commit (C-008)
// ---------------------------------------------------------------------------

export interface ArchivePreview {
  mediaVersionId: string;
  targetProjectId: string;
  targetScopeId: string;
  newMembership: boolean;
  noByteCopy: true;
  lineageVersionIds: string[];
}

/** Read-only plan for the inspector's archive preview step. */
export function previewArchiveToProject(
  db: MarkArtLandDb,
  input: { mediaVersionId: string; targetProjectId: string; includeLineage: boolean },
):
  | { ok: true; preview: ArchivePreview }
  | { ok: false; kind: "version_not_found" | "project_scope_missing" } {
  const version = db
    .select({ id: mediaAssetVersions.id })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version) return { ok: false, kind: "version_not_found" };
  const projectScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(
      and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, input.targetProjectId)),
    )
    .get();
  if (!projectScope) return { ok: false, kind: "project_scope_missing" };
  const lineageVersionIds = input.includeLineage
    ? listLineageVersionIds(db, input.mediaVersionId)
    : [];
  const existing = db
    .select({ id: mediaAssetMemberships.id })
    .from(mediaAssetMemberships)
    .where(
      and(
        eq(mediaAssetMemberships.scopeId, projectScope.id),
        eq(mediaAssetMemberships.mediaVersionId, input.mediaVersionId),
      ),
    )
    .get();
  return {
    ok: true,
    preview: {
      mediaVersionId: input.mediaVersionId,
      targetProjectId: input.targetProjectId,
      targetScopeId: projectScope.id,
      newMembership: !existing,
      noByteCopy: true,
      lineageVersionIds,
    },
  };
}

function listLineageVersionIds(db: MarkArtLandDb, mediaVersionId: string): string[] {
  // Requests that consumed this version as input → their other inputs are lineage.
  const consumedBy = db
    .select({ requestId: generationRequestInputs.requestId })
    .from(generationRequestInputs)
    .where(eq(generationRequestInputs.mediaVersionId, mediaVersionId))
    .all();
  const requestIds = [...new Set(consumedBy.map((row) => row.requestId))];
  if (requestIds.length === 0) return [];
  const siblings = db
    .select({ mediaVersionId: generationRequestInputs.mediaVersionId })
    .from(generationRequestInputs)
    .where(inArray(generationRequestInputs.requestId, requestIds))
    .all();
  return [...new Set(siblings.map((row) => row.mediaVersionId))].filter(
    (id) => id !== mediaVersionId,
  );
}

export interface ArchiveCommitResult {
  mediaVersionId: string;
  targetScopeId: string;
  membershipId: string;
  reused: boolean;
  lineageCommitted: number;
}

/**
 * Commit the archive: create the project membership (+ lineage memberships
 * when requested). The private membership stays untouched — archival is a
 * visibility relation, not a move.
 */
export function commitArchiveToProject(
  db: MarkArtLandDb,
  input: { mediaVersionId: string; targetProjectId: string; includeLineage: boolean },
):
  | { ok: true; commit: ArchiveCommitResult }
  | { ok: false; kind: "version_not_found" | "project_scope_missing" } {
  const version = db
    .select({ id: mediaAssetVersions.id })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version) return { ok: false, kind: "version_not_found" };
  const projectScope = db
    .select({ id: creationScopes.id })
    .from(creationScopes)
    .where(
      and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, input.targetProjectId)),
    )
    .get();
  if (!projectScope) return { ok: false, kind: "project_scope_missing" };
  const membership = ensureScopeMembership(db, {
    scopeId: projectScope.id,
    mediaVersionId: input.mediaVersionId,
    sourceKind: "archive",
    sourceId: input.mediaVersionId,
  });
  if (!membership.ok) return { ok: false, kind: "version_not_found" };
  let lineageCommitted = 0;
  if (input.includeLineage) {
    for (const lineageId of listLineageVersionIds(db, input.mediaVersionId)) {
      const result = ensureScopeMembership(db, {
        scopeId: projectScope.id,
        mediaVersionId: lineageId,
        sourceKind: "archive_lineage",
        sourceId: input.mediaVersionId,
      });
      if (result.ok && !result.reused) lineageCommitted++;
    }
  }
  return {
    ok: true,
    commit: {
      mediaVersionId: input.mediaVersionId,
      targetScopeId: projectScope.id,
      membershipId: membership.membershipId,
      reused: membership.reused,
      lineageCommitted,
    },
  };
}
