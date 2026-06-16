import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { chapters } from "@markartland/db";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ chapterIds: z.array(z.string()).min(1) });

/** Queue chapter-event extraction tasks (executed by the task center). */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db, taskCenter } = serverContext();
  const model = defaultModelRefForKind(db, projectId, "text");
  const rows = db
    .select({ id: chapters.id, title: chapters.title })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, parsed.data.chapterIds)))
    .all();

  const taskIds: string[] = [];
  for (const chapter of rows) {
    db.update(chapters).set({ eventState: "queued" }).where(eq(chapters.id, chapter.id)).run();
    const task = taskCenter.create({
      projectId,
      type: "chapter_event_extraction",
      relatedObject: { kind: "chapter", id: chapter.id },
      model,
      description: `Extract events: ${chapter.title}`,
    });
    taskIds.push(task.id);
  }
  return NextResponse.json({ taskIds });
}
