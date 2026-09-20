import { serverContext } from "@/lib/server/context";
import { transitionStoryboardAudio } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { storyboards } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  storyboardIds: z.array(z.string()).min(1),
  model: z.string().nullable().default(null),
});

/** Single or batch dialogue TTS — one task per storyboard subtitle line. */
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
  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "tts");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "tts" }, { status: 409 });
  }
  const rows = db
    .select({ id: storyboards.id, sceneNo: storyboards.sceneNo, order: storyboards.order })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), inArray(storyboards.id, parsed.data.storyboardIds)),
    )
    .all();

  const submission = emptyTaskSubmission();
  assertTaskEntrypoint("tts_generation", "page_route");
  for (const row of rows) {
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "tts_generation",
      relatedObject: { kind: "storyboard", id: row.id },
      model,
      description: `Generate dialogue audio: ${row.sceneNo}-${row.order + 1}`,
    });
    if (!result.reused) {
      transitionStoryboardAudio(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        row.id,
        "queue",
      );
    }
    addTaskSubmission(submission, result);
  }

  return NextResponse.json(submission);
}
