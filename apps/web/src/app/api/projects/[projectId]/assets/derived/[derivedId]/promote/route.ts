import { serverContext } from "@/lib/server/context";
import { promoteDerivedAsset } from "@/lib/server/dataObjects/assetCommands";
import { requireProject } from "@/lib/server/guard";
import { assets, derivedAssets } from "@markartland/db";
import { newId } from "@markartland/shared";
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
  const result = promoteDerivedAsset(
    db,
    { projectId, actor: "user", source: "api", operationId: newId("op") },
    derivedId,
  );
  if (!result.ok)
    return NextResponse.json(
      { error: result.code === "invalid_transition" ? "variation_not_generated" : result.code },
      { status: result.code === "not_found" ? 404 : 400 },
    );
  return NextResponse.json({ ok: true, baseAssetId: result.value.baseAssetId });
}
