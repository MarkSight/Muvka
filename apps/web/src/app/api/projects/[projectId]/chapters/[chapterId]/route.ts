import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; chapterId: string }> },
) {
  const { projectId, chapterId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db } = serverContext();
  const chapter = db
    .select()
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .get();
  if (!chapter) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ chapter });
}
