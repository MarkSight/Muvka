import { serverContext } from "@/lib/server/context";
import { deriveThreeViewPoses } from "@/lib/server/dataObjects/assetCommands";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

/** Create or overwrite the three canonical pose rows for a character sheet, then
 *  queue the unified generation service for each row (D-012/D-013). */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const result = deriveThreeViewPoses(
    db,
    {
      projectId,
      actor: "user",
      source: "api",
      operationId: `op_${crypto.randomUUID()}`,
    },
    assetId,
  );
  if (!result.ok) {
    const status = result.code === "invalid_relation" ? 404 : 400;
    return NextResponse.json({ error: result.code, message: result.message }, { status });
  }

  const model = defaultModelRefForKind(db, projectId, "image");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  assertTaskEntrypoint("derived_asset_generation", "page_route");
  const submission = emptyTaskSubmission();
  for (const row of result.value) {
    const task = taskCenter.createOrReuseActive({
      projectId,
      type: "derived_asset_generation",
      relatedObject: { kind: "derived_asset", id: row.id },
      model,
      description: `Generate derived image: ${row.name}`,
    });
    if (!task.reused) {
      transitionAssetGeneration(
        db,
        { projectId, actor: "user", source: "api", operationId: newId("op") },
        { kind: "derived_asset", id: row.id },
        "queue",
      );
    }
    addTaskSubmission(submission, task);
  }

  return NextResponse.json({
    derivedAssets: result.value,
    reused: result.reused ?? false,
    taskSubmission: submission,
  });
}
