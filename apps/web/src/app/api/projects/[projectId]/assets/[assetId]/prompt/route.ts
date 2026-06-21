import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { polishProjectAssetPrompt } from "@/lib/server/assetPrompt";
import { assets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { now } from "@markartland/shared";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; assetId: string }> },
) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db } = serverContext();
  const asset = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });

  try {
    const polished = await polishProjectAssetPrompt(db, projectId, {
      type: asset.type,
      name: asset.name,
      description: asset.description,
      prompt: asset.prompt,
      source: "api:asset_prompt_generate",
    });

    if (polished) {
      db.update(assets)
        .set({ prompt: polished, updatedAt: now() })
        .where(eq(assets.id, assetId))
        .run();
      return NextResponse.json({ ok: true, prompt: polished });
    }
  } catch (err: any) {
    return NextResponse.json({ error: err.message || "generation_failed" }, { status: 500 });
  }

  return NextResponse.json({ error: "empty_response" }, { status: 500 });
}
