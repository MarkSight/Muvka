import { projects } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { currentUserId } from "./auth";
import { serverContext } from "./context";

/** Project isolation guard: the project must exist AND belong to the user. */
export async function requireProject(projectId: string) {
  const userId = await currentUserId();
  if (!userId) return null;
  const { db } = serverContext();
  const project = db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .get();
  return project ?? null;
}
