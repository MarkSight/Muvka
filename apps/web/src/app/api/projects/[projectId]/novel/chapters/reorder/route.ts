import { serverContext } from "@/lib/server/context";
import { reorderNovelChapters } from "@/lib/server/dataObjects/narrativeCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ orderedChapterIds: z.array(z.string()) });

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid_payload" }, { status: 400 });
  }

  try {
    const { db } = serverContext();
    const orderedChapterIds = reorderNovelChapters(db, projectId, parsed.data.orderedChapterIds);
    return NextResponse.json({ orderedChapterIds });
  } catch (error) {
    const code = error instanceof Error ? error.message : String(error);
    if (code === "count_mismatch" || code === "unknown_chapter") {
      return NextResponse.json({ error: code }, { status: 400 });
    }
    throw error;
  }
}
