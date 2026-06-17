import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { chapters } from "@markartland/db";
import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const includeContent = new URL(req.url).searchParams.get("view") !== "summary";
  const { db } = serverContext();
  const rows = db
    .select({
      id: chapters.id,
      index: chapters.index,
      title: chapters.title,
      ...(includeContent ? { content: chapters.content } : {}),
      outline: chapters.outline,
      summary: chapters.summary,
      wordCount: chapters.wordCount,
      writeState: chapters.writeState,
      writeError: chapters.writeError,
      eventState: chapters.eventState,
      eventError: chapters.eventError,
    })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.index))
    .all();
  return NextResponse.json({ chapters: rows });
}
