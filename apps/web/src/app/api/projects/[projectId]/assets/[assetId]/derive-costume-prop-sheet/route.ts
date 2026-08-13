import { serverContext } from "@/lib/server/context";
import { deriveCostumePropSheet } from "@/lib/server/dataObjects/assetCommands";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { newId } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

/** One-click costume/prop-sheet template: create/reuse the row, then queue the
 *  unified generation service for it (D-012). */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const result = deriveCostumePropSheet(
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
  const task = taskCenter.createOrReuseActive({
    projectId,
    type: "derived_asset_generation",
    relatedObject: { kind: "derived_asset", id: result.value.id },
    model,
    description: `Generate derived image: ${result.value.name}`,
  });
  if (!task.reused) {
    transitionAssetGeneration(
      db,
      { projectId, actor: "user", source: "api", operationId: newId("op") },
      { kind: "derived_asset", id: result.value.id },
      "queue",
    );
  }
  addTaskSubmission(submission, task);

  return NextResponse.json({
    derivedAsset: result.value,
    reused: result.reused ?? false,
    taskSubmission: submission,
  });
}
