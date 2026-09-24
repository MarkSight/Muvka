import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { resolveProjectCreationScopeForUser } from "@/lib/server/creationScopeGuard";
import {
  getCreationThreadForUser,
  resolveCreationScope,
} from "@/lib/server/dataObjects/creationThreadCommands";
import {
  listPrivateMediaVersions,
  listProjectMediaVersions,
  listThreadMediaVersions,
} from "@/lib/server/dataObjects/mediaMembershipCommands";
import { syncProjectProductionMedia } from "@/lib/server/dataObjects/projectProductionMedia";
import type { MarkArtLandDb } from "@markartland/db";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Media asset collection API for the creation home (C-007, D-008,
 * T-E05-F05-030).
 *
 * Read-only listing over the membership relation — one tab per visibility
 * surface (session outputs / private library / project library). The response
 * body IS the MediaVersionPage DTO: opaque version ids and technical metadata
 * only — physical Data Root paths, provider URLs and hashes-as-locations never
 * leave the server. Archival preview/commit lives on
 * /api/media-versions/[id]/copy-to-project, not here.
 */

const AssetsQuerySchema = z.object({
  tab: z.enum(["session", "private", "project"]),
  threadId: z.string().min(1).max(128).optional(),
  projectId: z.string().min(1).max(128).optional(),
  cursor: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  mediaKind: z.enum(["image", "video", "audio"]).optional(),
});

function ownsLiveProject(db: MarkArtLandDb, userId: string, projectId: string): boolean {
  const row = db.$client
    .prepare("SELECT user_id, deleted_at FROM projects WHERE id = ?")
    .get(projectId) as { user_id: string; deleted_at: number } | undefined;
  return !!row && row.deleted_at === 0 && row.user_id === userId;
}

export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const parsed = AssetsQuerySchema.safeParse({
    tab: url.searchParams.get("tab") ?? undefined,
    threadId: url.searchParams.get("threadId") ?? undefined,
    projectId: url.searchParams.get("projectId") ?? undefined,
    cursor: url.searchParams.get("cursor") ?? undefined,
    limit: url.searchParams.get("limit") ?? undefined,
    mediaKind: url.searchParams.get("mediaKind") ?? undefined,
  });
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { tab, threadId, projectId, cursor, limit, mediaKind } = parsed.data;
  const { db } = serverContext();

  if (tab === "project") {
    if (!projectId) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    // requireProject-equivalent: foreign, deleted and missing projects all read
    // as 404 before any membership row is touched (D-004, 统一 404).
    let guard = resolveProjectCreationScopeForUser(db, userId, projectId);
    if (!guard.ok && ownsLiveProject(db, userId, projectId)) {
      // A project never used on the creation home has no scope row yet; its
      // owner opening the tab creates it (instead of a permanent 404).
      const created = resolveCreationScope(db, userId, { kind: "project", projectId });
      if (created.ok) guard = resolveProjectCreationScopeForUser(db, userId, projectId);
    }
    if (!guard.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
    // First page only: bring the project's production images into the tab.
    if (!cursor) {
      syncProjectProductionMedia(db, { projectId, scopeId: guard.scope.id, ownerUserId: userId });
    }
    return NextResponse.json(listProjectMediaVersions(db, { projectId, cursor, limit, mediaKind }));
  }

  if (tab === "session") {
    if (!threadId) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    // Owner-checked thread read: foreign, missing and soft-deleted threads all
    // read as 404 — cross-user probing learns nothing.
    const thread = getCreationThreadForUser(db, userId, threadId);
    if (!thread.ok) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json(listThreadMediaVersions(db, { threadId, cursor, limit, mediaKind }));
  }

  return NextResponse.json(listPrivateMediaVersions(db, { userId, cursor, limit, mediaKind }));
}
