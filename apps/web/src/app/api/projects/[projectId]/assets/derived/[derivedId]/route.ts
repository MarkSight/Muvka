import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { hasPatchChanges } from "@/lib/server/mediaMutations";
import { assets, derivedAssets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; derivedId: string }> };

const PatchBody = z.object({
  name: z.string().optional(),
  prompt: z.string().optional(),
  usageScenario: z.string().optional(),
  /** re-pull the base asset's current image as this variation's reference so
   *  it re-aligns after the base was repainted */
  resyncReference: z.boolean().optional(),
});

/** Edit a derived asset (variation) — name, prompt, usage scenario, or re-sync
 *  its reference image from the base. */
export async function PATCH(req: Request, ctx: Params) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = PatchBody.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const { resyncReference, ...fields } = parsed.data;
  const patch: Record<string, unknown> = { ...fields };

  if (resyncReference) {
    const row = db
      .select({ baseAssetId: derivedAssets.baseAssetId })
      .from(derivedAssets)
      .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
      .get();
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const base = db
      .select({ generated: assets.generatedImagePath, reference: assets.referenceImagePath })
      .from(assets)
      .where(eq(assets.id, row.baseAssetId))
      .get();
    patch.referenceImagePath = base?.generated ?? base?.reference ?? null;
  }

  const current = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
    .get();
  if (current && hasPatchChanges(current, patch)) {
    db.update(derivedAssets)
      .set(patch)
      .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
      .run();
  }
  const updated = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.id, derivedId), eq(derivedAssets.projectId, projectId)))
    .get();
  return NextResponse.json({ derivedAsset: updated ?? null });
}
