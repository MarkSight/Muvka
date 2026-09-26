import { projects } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { currentUserId } from "./auth";
import { serverContext } from "./context";

/**
 * 项目隔离闸门：项目必须存在，并且属于当前登录用户。
 *
 * 返回项目行；`null` 的含义是「不可见」——未登录、项目不存在、不属于当前用户、已进回收站
 * （未传 `includeDeleted` 时）四种情况合并成同一个 `null`，调用方一律映射 404，避免泄露
 * 他人项目是否存在。
 * 只读，不修改状态；`includeDeleted: true` 只给回收站/恢复这类明确要看到已删项目的入口用。
 */
export async function requireProject(
  projectId: string,
  options: { includeDeleted?: boolean } = {},
) {
  const userId = await currentUserId();
  if (!userId) return null;
  const { db } = serverContext();
  const clauses = [eq(projects.id, projectId), eq(projects.userId, userId)];
  if (!options.includeDeleted) clauses.push(eq(projects.deletedAt, 0));
  const project = db
    .select()
    .from(projects)
    .where(and(...clauses))
    .get();
  return project ?? null;
}
