import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapterEvents } from "@markartland/db";
import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const rows = db
    .select()
    .from(chapterEvents)
    .where(eq(chapterEvents.projectId, projectId))
    .orderBy(asc(chapterEvents.order))
    .all();
  return NextResponse.json({ events: rows });
}
