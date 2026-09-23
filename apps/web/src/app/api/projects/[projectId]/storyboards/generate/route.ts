import { serverContext } from "@/lib/server/context";
import { admitGenerationConsumer } from "@/lib/server/continuityGenerationConsumers";
import { transitionStoryboardGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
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
  // "regenerate": author a fresh, standard-service-validated prompt before
  // dispatch (see docs/designs/2026-09-05-提示词生成与媒体生成原子化.md).
  // Defaults to "reuse" (today's behavior) so any caller not yet updated to
  // pass this explicitly keeps working unchanged.
  promptMode: z.enum(["reuse", "regenerate"]).default("reuse"),
  confirmed: z.boolean().optional(),
});

/** Enqueue storyboard image (re)generation — same task the worker drives for the `storyboard` image target. */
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
  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "image");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  const rows = db
    .select({
      id: storyboards.id,
      sceneNo: storyboards.sceneNo,
      order: storyboards.order,
      scriptEpisodeId: storyboards.scriptEpisodeId,
    })
    .from(storyboards)
    .where(
      and(eq(storyboards.projectId, projectId), inArray(storyboards.id, parsed.data.storyboardIds)),
    )
    .all();

  const submission = emptyTaskSubmission();
  const denials = [];
  for (const row of rows) {
    const admission = admitGenerationConsumer(db, {
      projectId,
      target: { kind: "storyboard", storyboardId: row.id },
      confirmed: parsed.data.confirmed,
      actor: parsed.data.confirmed ? project.userId : undefined,
      reason: parsed.data.confirmed ? "Confirmed from the storyboard generation form." : undefined,
    });
    if (!admission.ok || admission.value.decision !== "ready") {
      denials.push({
        storyboardId: row.id,
        code: admission.ok
          ? (admission.value.errorCode ?? "continuity_unavailable")
          : admission.code,
        details: admission.ok ? admission.value.details : undefined,
        confirmation: admission.ok ? admission.value.confirmation : undefined,
      });
    }
  }
  if (denials.length > 0) {
    const code = denials[0]?.code ?? "continuity_unavailable";
    return NextResponse.json({ error: code, code, failures: denials }, { status: 409 });
  }
  assertTaskEntrypoint("storyboard_image_generation", "page_route");
  for (const row of rows) {
    const result = taskCenter.createOrReuseActive({
      projectId,
      type: "storyboard_image_generation",
      relatedObject: { kind: "storyboard", id: row.id },
      model,
      description: `Generate storyboard image: ${row.sceneNo}-${row.order + 1}`,
      payload: {
        promptMode: parsed.data.promptMode,
        scriptEpisodeId: row.scriptEpisodeId,
        desc: { key: "storyboard_image", params: { scene: row.sceneNo, shot: row.order + 1 } },
      },
    });
    if (!result.reused) {
      transitionStoryboardGeneration(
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
