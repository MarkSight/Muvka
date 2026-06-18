import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import {
  deleteAssetRows,
  deleteDerivedAssetRows,
  deleteStoryboardRows,
  deleteVideoTrackRows,
} from "@/lib/server/mediaMutations";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Delete a canvas node and everything that only makes sense with it. The canvas
 * is a live view over real tables, so a delete here removes the underlying row
 * plus its join edges (it does not orphan storyboard/track references). Asset
 * deletion also removes its derived assets.
 */
const Body = z.object({
  kind: z.enum(["asset", "derived", "storyboard", "track"]),
  id: z.string(),
});

export async function DELETE(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  const { db, taskCenter } = serverContext();
  const { kind, id } = parsed.data;

  switch (kind) {
    case "asset": {
      return NextResponse.json({
        ok: true,
        count: deleteAssetRows(db, projectId, [id], taskCenter),
      });
    }
    case "derived": {
      return NextResponse.json({
        ok: true,
        count: deleteDerivedAssetRows(db, projectId, [id], taskCenter),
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
