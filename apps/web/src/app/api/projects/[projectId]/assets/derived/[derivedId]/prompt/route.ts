import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { polishProjectAssetPrompt } from "@/lib/server/assetPrompt";
import { assets, derivedAssets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; derivedId: string }> },
) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const derived = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, derivedId)))
    .get();
  if (!derived) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const base = db.select().from(assets).where(eq(assets.id, derived.baseAssetId)).get();
  if (!base) return NextResponse.json({ error: "base_not_found" }, { status: 404 });

  try {
    const polished = await polishProjectAssetPrompt(db, projectId, {
      type: base.type,
      name: `${base.name} · ${derived.name}`,
      description: [base.description, derived.usageScenario, derived.prompt].filter(Boolean).join("\n"),
      prompt: derived.prompt,
      derivative: true,
      source: "api:derived_asset_generate",
    });

    if (polished) {
      db.update(derivedAssets)
        .set({ prompt: polished })
        .where(eq(derivedAssets.id, derivedId))
        .run();
      return NextResponse.json({ ok: true, prompt: polished });
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "generation_failed" }, { status: 500 });
  }

  return NextResponse.json({ error: "empty_response" }, { status: 500 });
}
