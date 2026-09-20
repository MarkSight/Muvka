import { serverContext } from "@/lib/server/context";
import { updateChapter } from "@/lib/server/dataObjects/narrativeCommands";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { selectChaptersForExtractionInStoryOrder } from "@/lib/server/novelOrdering";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ chapterIds: z.array(z.string()).min(1) });

/** Queue chapter-event extraction tasks (executed by the task center). */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db, taskCenter } = serverContext();
  const model = defaultModelRefForKind(db, projectId, "text");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "text" }, { status: 409 });
  }
  const { eligible, skipped } = selectChaptersForExtractionInStoryOrder(
    db,
    projectId,
    parsed.data.chapterIds,
  );

  const submission = emptyTaskSubmission();
  assertTaskEntrypoint("chapter_event_extraction", "page_route");
  for (const chapter of eligible) {
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "chapter_event_extraction",
      relatedObject: { kind: "chapter", id: chapter.id },
      model,
      description: `Extract events: ${chapter.title}`,
    });
    if (!result.reused) {
      updateChapter(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        chapter.id,
        { eventState: "queued" },
      );
    }
    addTaskSubmission(submission, result);
  }
  // Chapters not yet written are reported back, never silently queued — the UI
  // surfaces them so the user knows extraction was skipped (not failing).
  return NextResponse.json({ ...submission, skipped });
}
