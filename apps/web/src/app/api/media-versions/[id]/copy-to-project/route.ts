import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveProjectCreationScopeForUser } from "@/lib/server/creationScopeGuard";
import {
  commitArchiveToProject,
  previewArchiveToProject,
} from "@/lib/server/dataObjects/mediaMembershipCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  type MarkArtLandDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Media version → project archive API (C-008, D-014/D-023, T-E05-F05-030).
 *
 * Two-step archive in ONE endpoint: without `confirm` the call is a read-only
 * preview plan (no membership rows are written); with `confirm: true` the
 * commit creates the project membership (+ lineage memberships when asked) —
 * archival is a visibility relation and NEVER copies bytes. Commit idempotency
 * is owned by the unique (scope, version) membership pair, so a replayed
 * commit answers `reused: true` with the same membership id.
 */

type Params = { params: Promise<{ id: string }> };

const CopyToProjectBodySchema = z
  .object({
    targetProjectId: z.string().min(1).max(128),
    // Client correlation only (same contract note as the thread collection
    // route): commit dedupe is the (scope, version) unique pair — requestId
    // never idempotes anything here.
    requestId: z.string().min(1).max(128).optional(),
    includeLineage: z.boolean().optional(),
    confirm: z.boolean().optional(),
  })
  .strict();

/**
 * Prove the caller can see this media version before any archive step:
 * `ownerUserId === caller`, or an ACTIVE membership inside one of the caller's
 * live scopes — a private scope owned by the caller, or a project scope whose
 * project is alive and owned by the caller. Invisible and missing versions are
 * indistinguishable (统一 404): cross-user probing learns nothing.
 */
function isMediaVersionVisibleToUser(
  db: MarkArtLandDb,
  userId: string,
  mediaVersionId: string,
): boolean {
  const version = db
    .select({ ownerUserId: mediaAssetVersions.ownerUserId })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, mediaVersionId))
    .get();
  if (!version) return false;
  if (version.ownerUserId === userId) return true;
  const memberships = db
    .select({
      kind: creationScopes.kind,
      projectId: creationScopes.projectId,
      ownerUserId: creationScopes.ownerUserId,
    })
    .from(mediaAssetMemberships)
    .innerJoin(creationScopes, eq(creationScopes.id, mediaAssetMemberships.scopeId))
    .where(
      and(
        eq(mediaAssetMemberships.mediaVersionId, mediaVersionId),
        eq(mediaAssetMemberships.state, "active"),
      ),
    )
    .all();
  return memberships.some((membership) => {
    if (membership.kind === "private") return membership.ownerUserId === userId;
    if (!membership.projectId) return false;
    const project = db.$client
      .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
      .get(membership.projectId) as { user_id: string; deleted_at: number } | undefined;
    return project !== undefined && project.deleted_at === 0 && project.user_id === userId;
  });
}

export async function POST(req: Request, ctx: Params) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { id } = await ctx.params;
  const parsed = CopyToProjectBodySchema.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const { targetProjectId, includeLineage = false, confirm = false } = parsed.data;

  // Target project authorization first (requireProject-equivalent): foreign,
  // deleted and missing target projects read as 404 — same rule as the assets
  // project tab (D-004).
  const guard = resolveProjectCreationScopeForUser(db, userId, targetProjectId);
  if (!guard.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });

  // The version must be visible to the caller before anything is planned or
  // committed; foreign versions read as not found, never as forbidden.
  if (!isMediaVersionVisibleToUser(db, userId, id)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  if (!confirm) {
    // C-008 preview step: a read-only plan — no membership rows are written.
    const preview = previewArchiveToProject(db, {
      mediaVersionId: id,
      targetProjectId,
      includeLineage,
    });
    if (!preview.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json({ preview: preview.preview });
  }

  // Commit step: idempotent by the (scope, version) unique pair — replaying an
  // already-committed archive returns reused=true with the same membershipId.
  const commit = commitArchiveToProject(db, {
    mediaVersionId: id,
    targetProjectId,
    includeLineage,
  });
  if (!commit.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ commit: commit.commit });
}
