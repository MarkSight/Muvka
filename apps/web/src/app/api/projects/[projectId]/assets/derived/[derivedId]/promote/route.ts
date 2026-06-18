import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { hasPatchChanges } from "@/lib/server/mediaMutations";
import { assets, derivedAssets } from "@markartland/db";
import { now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; derivedId: string }> };

/**
 * Promote a variation: copy its generated image onto the base asset as the
 * base's primary image (when a variation turned out better than the original).
 * Non-destructive — the variation row is left intact.
 */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const variation = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
    .get();
  if (!variation) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!variation.generatedImagePath) {
    return NextResponse.json({ error: "variation_not_generated" }, { status: 400 });
  }

  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, variation.baseAssetId), eq(assets.projectId, projectId)))
    .get();
  const patch = {
    generatedImagePath: variation.generatedImagePath,
    generationState: "succeeded",
    errorReason: null,
  };
  if (base && hasPatchChanges(base, patch)) {
    db.update(assets)
      .set({ ...patch, updatedAt: now() })
      .where(and(eq(assets.id, variation.baseAssetId), eq(assets.projectId, projectId)))
      .run();
  }

  return NextResponse.json({ ok: true, baseAssetId: variation.baseAssetId });
}
