import { serverContext } from "@/lib/server/context";
import { deriveAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

type Params = { params: Promise<{ projectId: string; assetId: string }> };

const Body = z.object({
  kind: z.enum([
    "outfit",
    "expression",
    "injured",
    "age",
    "time_of_day",
    "damaged",
    "pose",
    "other",
  ]),
  name: z.string().min(1),
  prompt: z.string().default(""),
  usageScenario: z.string().default(""),
});

/** Create a derived version of a base asset (outfit, injury, night state …). */
export async function POST(req: Request, ctx: Params) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
    .get();
  if (!base) return NextResponse.json({ error: "base_asset_not_found" }, { status: 404 });

  const result = deriveAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    {
      baseAssetId: assetId,
      ...parsed.data,
      // The derivation inherits the base identity prompt so consistency holds.
      prompt: parsed.data.prompt || base.prompt,
      referenceImagePath: base.generatedImagePath ?? base.referenceImagePath,
    },
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code },
      { status: result.code === "invalid_relation" ? 404 : 400 },
    );
  return NextResponse.json({ derivedAsset: result.value });
}
