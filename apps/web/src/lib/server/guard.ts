import { projects } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { currentUserId } from "./auth";
import { serverContext } from "./context";

/** Project isolation guard: the project must exist AND belong to the user. */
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
