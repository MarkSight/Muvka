import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { assets, derivedAssets } from "@markartland/db";
import { newId, now } from "@markartland/shared";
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

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  const { db } = serverContext();
  const base = db
    .select()
    .from(assets)
    .where(and(eq(assets.id, assetId), eq(assets.projectId, projectId)))
    .get();
  if (!base) return NextResponse.json({ error: "base_asset_not_found" }, { status: 404 });

  const derived = {
    id: newId("das"),
    projectId,
    baseAssetId: assetId,
    ...parsed.data,
    // The derivation inherits the base identity prompt so consistency holds.
    prompt: parsed.data.prompt || base.prompt,
    referenceImagePath: base.generatedImagePath ?? base.referenceImagePath,
    createdAt: now(),
  };
  db.insert(derivedAssets).values(derived).run();
  return NextResponse.json({ derivedAsset: derived });
}
