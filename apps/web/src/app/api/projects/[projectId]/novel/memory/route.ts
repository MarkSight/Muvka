import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { novelMemory } from "@markartland/db";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Expose the running authoring memory for the "Story memory" peek panel. */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const memory = db.select().from(novelMemory).where(eq(novelMemory.projectId, projectId)).get();
  return NextResponse.json({ memory: memory ?? null });
}
