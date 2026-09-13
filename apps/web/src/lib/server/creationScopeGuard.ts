import type { MarkArtLandDb } from "@markartland/db";
import { creationScopes } from "@markartland/db";

/**
 * Creation scope guard (首页会话式生成与项目选择 D-004/D-022, T020).
 *
 * `scope.ownerUserId` is an index/audit column — it NEVER substitutes for
 * authorization:
 * - private scopes resolve against the authenticated user id;
 * - project scopes re-check the owning project on EVERY sensitive operation
 *   (deleted or foreign projects read as not found — no information leak);
 * - forged or dangling scopeIds read as not found (统一 404).
 */

export type CreationScopeGuardResult =
  | {
      ok: true;
      scope: { id: string; kind: "private" | "project"; projectId: string | null };
    }
  | { ok: false; reason: "not_found" | "forbidden" };

export function assertCreationScopeAccess(
  db: MarkArtLandDb,
  userId: string,
  scopeId: string,
): CreationScopeGuardResult {
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, scopeId)).get();
  if (!scope) return { ok: false, reason: "not_found" };

  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return { ok: false, reason: "not_found" };
    // Invariant D-022: a private scope never carries a project id.
    if (scope.projectId !== null) return { ok: false, reason: "not_found" };
    return { ok: true, scope: { id: scope.id, kind: "private", projectId: null } };
  }

  if (scope.kind === "project") {
    if (!scope.projectId) return { ok: false, reason: "not_found" };
    const project = db.$client
      .prepare("SELECT id, user_id, deleted_at FROM projects WHERE id = ?")
      .get(scope.projectId) as { id: string; user_id: string; deleted_at: number } | undefined;
    // Deleted and foreign projects are indistinguishable from missing ones.
    if (!project || project.deleted_at !== 0) return { ok: false, reason: "not_found" };
    if (project.user_id !== userId) return { ok: false, reason: "not_found" };
    return { ok: true, scope: { id: scope.id, kind: "project", projectId: scope.projectId } };
  }

  return { ok: false, reason: "not_found" };
}

/**
 * Resolve the scope a project selection maps to, after an explicit
 * requireProject-equivalent ownership check. Used by routes that receive
 * `{ kind: "project", projectId }` — the project row is re-verified here so
 * the caller cannot bypass the check with a stale reference.
 */
export function resolveProjectCreationScopeForUser(
  db: MarkArtLandDb,
  userId: string,
  projectId: string,
): CreationScopeGuardResult {
  const project = db.$client
    .prepare("SELECT id, user_id, deleted_at FROM projects WHERE id = ?")
    .get(projectId) as { id: string; user_id: string; deleted_at: number } | undefined;
  if (!project || project.deleted_at !== 0) return { ok: false, reason: "not_found" };
  if (project.user_id !== userId) return { ok: false, reason: "not_found" };
  const scope = db
    .select()
    .from(creationScopes)
    .where(and(eq(creationScopes.kind, "project"), eq(creationScopes.projectId, projectId)))
    .get();
  if (!scope) return { ok: false, reason: "not_found" };
  return { ok: true, scope: { id: scope.id, kind: "project", projectId } };
}

import { and, eq } from "drizzle-orm";
