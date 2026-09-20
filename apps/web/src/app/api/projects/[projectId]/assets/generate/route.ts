import { serverContext } from "@/lib/server/context";
import { transitionAssetGeneration } from "@/lib/server/dataObjects/generationStateTransitions";
import { defaultModelRefForKind } from "@/lib/server/defaultModels";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assertTaskEntrypoint } from "@/lib/server/taskCreationPolicy";
import { addTaskSubmission, emptyTaskSubmission } from "@/lib/server/taskSubmission";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  assetIds: z.array(z.string()).default([]),
  derivedAssetIds: z.array(z.string()).default([]),
  model: z.string().nullable().default(null),
  // "regenerate": author a fresh, standard-service-validated prompt before
  // dispatch (see docs/designs/2026-09-05-提示词生成与媒体生成原子化.md).
  // Defaults to "reuse" (today's behavior — dispatch whatever prompt text is
  // currently stored) so any caller not yet updated to pass this explicitly
  // keeps working unchanged.
  promptMode: z.enum(["reuse", "regenerate"]).default("reuse"),
});

/** Batch-queue image generation for assets and/or derived assets. */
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
  // Preflight: no enabled image provider → don't create doomed tasks that spin
  // and fail. Tell the user to configure/connect a model service first.
  if (!model) {
    return NextResponse.json({ error: "model_not_configured", kind: "image" }, { status: 409 });
  }
  const submission = emptyTaskSubmission();

  if (parsed.data.assetIds.length > 0) {
    assertTaskEntrypoint("asset_image_generation", "page_route");
    const rows = db
      .select({ id: assets.id, name: assets.name })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), inArray(assets.id, parsed.data.assetIds)))
      .all();
    for (const row of rows) {
      const result = taskCenter.createOrReuseActive({
        projectId,
        type: "asset_image_generation",
        relatedObject: { kind: "asset", id: row.id },
        model,
        description: `Generate image: ${row.name}`,
        payload: {
          promptMode: parsed.data.promptMode,
          desc: { key: "asset_image", params: { name: row.name } },
        },
      });
      if (!result.reused) {
        transitionAssetGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          { kind: "asset", id: row.id },
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    }
  }

  if (parsed.data.derivedAssetIds.length > 0) {
    assertTaskEntrypoint("derived_asset_generation", "page_route");
    const rows = db
      .select({ id: derivedAssets.id, name: derivedAssets.name })
      .from(derivedAssets)
      .where(
        and(
          eq(derivedAssets.projectId, projectId),
          inArray(derivedAssets.id, parsed.data.derivedAssetIds),
        ),
      )
      .all();
    for (const row of rows) {
      const result = taskCenter.createOrReuseActive({
        projectId,
        type: "derived_asset_generation",
        relatedObject: { kind: "derived_asset", id: row.id },
        model,
        description: `Generate derived image: ${row.name}`,
        payload: {
          promptMode: parsed.data.promptMode,
          desc: { key: "derived_image", params: { name: row.name } },
        },
      });
      if (!result.reused) {
        transitionAssetGeneration(
          db,
          { projectId, actor: "user", source: "api", operationId: newId("op") },
          { kind: "derived_asset", id: row.id },
          "queue",
        );
      }
      addTaskSubmission(submission, result);
    }
  }

  return NextResponse.json(submission);
}
