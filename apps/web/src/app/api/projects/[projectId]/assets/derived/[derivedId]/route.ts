import { serverContext } from "@/lib/server/context";
import { deleteDerivedAssets, updateDerivedAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; derivedId: string }> };

const PatchBody = z.object({
  name: z.string().optional(),
  prompt: z.string().optional(),
  usageScenario: z.string().optional(),
  tags: z.array(z.string()).optional(),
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

  const parsed = PatchBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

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
      .where(and(eq(assets.projectId, projectId), eq(assets.id, row.baseAssetId)))
      .get();
    if (!base) return NextResponse.json({ error: "not_found" }, { status: 404 });
    patch.referenceImagePath = base.generated ?? base.reference ?? null;
  }

  const result = updateDerivedAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    derivedId,
    patch,
  );
  return NextResponse.json({ derivedAsset: result.ok ? result.value : null });
}
