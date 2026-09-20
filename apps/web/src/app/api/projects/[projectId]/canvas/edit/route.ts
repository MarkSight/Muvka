import { serverContext } from "@/lib/server/context";
import { updateAsset, updateDerivedAsset } from "@/lib/server/dataObjects/assetCommands";
import { transitionStoryboardGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, derivedAssets, storyboards } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Instruction edit (image-to-image) for an image-bearing node. Enqueues the
 * node's normal image-generation task, but carries an `instruction` in the
 * payload — the worker folds it into the prompt and uses the current result as
 * the leading reference, leaving the stored prompt untouched.
 */
const Body = z.object({
  kind: z.enum(["asset", "derived", "storyboard"]),
  id: z.string(),
  instruction: z.string().min(1),
  model: z.string().nullable().default(null),
});

const TASK_TYPE = {
  asset: "asset_image_generation",
  derived: "derived_asset_generation",
  storyboard: "storyboard_image_generation",
} as const;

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
  const { kind, id, instruction } = parsed.data;

  const { db, taskCenter } = serverContext();
  const model = parsed.data.model ?? defaultModelRefForKind(db, projectId, "image");
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }

  // Verify the node exists in this project.
  if (kind === "asset") {
    const row = db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.id, id), eq(assets.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  } else if (kind === "derived") {
    const row = db
      .select({ id: derivedAssets.id })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.id, id), eq(derivedAssets.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  } else {
    const row = db
      .select({ id: storyboards.id })
      .from(storyboards)
      .where(and(eq(storyboards.id, id), eq(storyboards.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  assertTaskEntrypoint(TASK_TYPE[kind], "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: TASK_TYPE[kind],
    relatedObject: { kind: kind === "derived" ? "derived_asset" : kind, id },
    model,
    payload: { instruction },
    description: `Edit ${kind} image: ${instruction.slice(0, 40)}`,
  });
  if (!result.reused) {
    if (kind === "asset") {
      updateAsset(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        id,
        { generationState: "queued" },
      );
    } else if (kind === "derived") {
      updateDerivedAsset(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        id,
        { generationState: "queued" },
      );
    } else {
      transitionStoryboardGeneration(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        id,
        "queue",
      );
    }
  }

  const submission = emptyTaskSubmission();
  addTaskSubmission(submission, result);
  return NextResponse.json({ ...submission, taskId: result.task.id });
}
