import { CanvasNodeCreationError, createConnectedCanvasNode } from "@/lib/server/canvasNodes";
import { serverContext } from "@/lib/server/context";
import { deleteAssets, deleteDerivedAssets } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { deleteStoryboardRows, deleteVideoTrackRows } from "@/lib/server/mediaMutations";
import { autoEnqueueObjectPrompt } from "@/lib/server/promptGeneration";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { type PromptTargetKind, newId } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Delete a canvas node and everything that only makes sense with it. The canvas
 * is a live view over real tables, so a delete here removes the underlying row
 * plus its join edges (it does not orphan storyboard/track references). Asset
 * deletion also removes its derived assets.
 */
const DeleteBody = z.object({
  kind: z.enum(["asset", "derived", "storyboard", "track"]),
  id: z.string(),
});

const CreateBody = z.object({
  episodeId: z.string(),
  source: z.object({
    kind: z.enum(["asset", "derived", "storyboard"]),
    id: z.string(),
  }),
  nodeType: z.enum(["derived", "storyboard", "track"]),
  position: z.object({ x: z.number().finite(), y: z.number().finite() }),
  name: z.string().optional(),
  variationKind: z
    .enum(["outfit", "expression", "injured", "age", "time_of_day", "damaged", "pose", "other"])
    .optional(),
});

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = CreateBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    const { db, taskCenter } = serverContext();
    const created = createConnectedCanvasNode(db, { projectId, ...parsed.data });
    // First-creation injection: a canvas-created derived asset copies the base
    // prompt and a canvas-created storyboard/track starts blank — route each new
    // authored object through the standard service so its prompt gets the style
    // section and reference closure. Best-effort; runs after the create txn
    // commits so it never rolls the node creation back.
    const targetKind: PromptTargetKind | null =
      created.nodeKind === "derived"
        ? "derived_asset"
        : created.nodeKind === "track"
          ? "video_track"
          : created.nodeKind === "storyboard"
            ? "storyboard"
            : null;
    if (targetKind) {
      autoEnqueueObjectPrompt(
        db,
        taskCenter,
        projectId,
        { kind: targetKind, id: created.nodeId },
        { hasPrompt: created.nodeKind === "derived" },
      );
    }
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    if (error instanceof CanvasNodeCreationError) {
      return NextResponse.json(
        { error: error.code },
        { status: error.code.endsWith("not_found") ? 404 : 400 },
      );
    }
    throw error;
  }
}

export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = DeleteBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  const { db, taskCenter } = serverContext();
  const { kind, id } = parsed.data;

  switch (kind) {
    case "asset": {
      const result = deleteAssets(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        [id],
        taskCenter,
      );
      return NextResponse.json({
        ok: true,
        count: result.ok ? result.value.count : 0,
      });
    }
    case "derived": {
      const result = deleteDerivedAssets(
        db,
        { projectId, actor: "user", source: "canvas", operationId: newId("op") },
        [id],
        taskCenter,
      );
      return NextResponse.json({
        ok: true,
        count: result.ok ? result.value.count : 0,
      });
    }
    case "storyboard": {
      return NextResponse.json({
        ok: true,
        count: deleteStoryboardRows(db, projectId, [id], taskCenter),
      });
    }
    case "track": {
      return NextResponse.json({
        ok: true,
        count: deleteVideoTrackRows(db, projectId, [id], taskCenter),
      });
    }
  }
}
