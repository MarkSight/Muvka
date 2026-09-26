/**
 * 创作会话作用域守卫（首页会话式生成与项目选择 D-004/D-022，T020）的判据与拒绝语义。
 *
 * `scope.ownerUserId` 是索引/审计列，永远不能替代授权：
 * - private 作用域按登录用户 id 解析，且不得携带项目 id；
 * - project 作用域在每次敏感操作都重查归属项目（已删除或他人的项目读作不存在，不泄露存在性）；
 * - 伪造或悬空的 scopeId 同样读作不存在（统一 404）。
 */

import type { MarkArtLandDb } from "@markartland/db";
import { creationScopes } from "@markartland/db";

/**
 * 守卫结果。拒绝原因目前只有 `not_found`——私密越权、跨用户、已删除项目都返回它，统一成 404；
 * `forbidden` 保留在类型里，当前没有分支产生它。
 */
export type CreationScopeGuardResult =
  | {
      ok: true;
      scope: { id: string; kind: "private" | "project"; projectId: string | null };
    }
  | { ok: false; reason: "not_found" | "forbidden" };

/**
 * 校验给定作用域对当前用户可用。
 *
 * private：只有 `ownerUserId` 等于本人且不带项目 id 才通过；更严格的一步是拒绝「私密作用域带
 * 项目 id」这种破坏不变量的脏数据。
 * project：先查项目存在且未删除、属于本人，再返回作用域。任何一步不通过都是 `not_found`，
 * 让越权与「不存在」在外部看来一样。只读，不改数据。
 */
export function assertCreationScopeAccess(
  db: MarkArtLandDb,
  userId: string,
  scopeId: string,
): CreationScopeGuardResult {
  const scope = db.select().from(creationScopes).where(eq(creationScopes.id, scopeId)).get();
  if (!scope) return { ok: false, reason: "not_found" };

  if (scope.kind === "private") {
    if (scope.ownerUserId !== userId) return { ok: false, reason: "not_found" };
    // 不变量 D-022：私密作用域永远不带项目 id。
    if (scope.projectId !== null) return { ok: false, reason: "not_found" };
    return { ok: true, scope: { id: scope.id, kind: "private", projectId: null } };
  }

  if (scope.kind === "project") {
    if (!scope.projectId) return { ok: false, reason: "not_found" };
    const project = db.$client
      .prepare("SELECT id, user_id, deleted_at FROM projects WHERE id = ?")
      .get(scope.projectId) as { id: string; user_id: string; deleted_at: number } | undefined;
    // 已删除与他人的项目读起来和不存在一样。
    if (!project || project.deleted_at !== 0) return { ok: false, reason: "not_found" };
    if (project.user_id !== userId) return { ok: false, reason: "not_found" };
    return { ok: true, scope: { id: scope.id, kind: "project", projectId: scope.projectId } };
  }

  return { ok: false, reason: "not_found" };
}

/**
 * 把项目选择映射成作用域，等价于先做一次 `requireProject` 级别的归属校验。
 *
 * 给收到 `{ kind: "project", projectId }` 的路由用：这里重验项目行，调用方无法靠过期引用绕过检查。
 * 项目不存在、已删除或不属于本人都返回 `not_found`；项目存在但没有 project 作用域行，也返回
 * `not_found`（此时作用域尚未建立）。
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
