import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { selectChaptersForExtractionInStoryOrder } from "@/lib/server/novelOrdering";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { chapters } from "@markartland/db";
import { eq } from "drizzle-orm";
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
  const rows = selectChaptersForExtractionInStoryOrder(db, projectId, parsed.data.chapterIds);

  const submission = emptyTaskSubmission();
  for (const chapter of rows) {
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "chapter_event_extraction",
      relatedObject: { kind: "chapter", id: chapter.id },
      model,
      description: `Extract events: ${chapter.title}`,
    });
    if (!result.reused) {
      db.update(chapters).set({ eventState: "queued" }).where(eq(chapters.id, chapter.id)).run();
    }
    addTaskSubmission(submission, result);
  }
  return NextResponse.json(submission);
}
