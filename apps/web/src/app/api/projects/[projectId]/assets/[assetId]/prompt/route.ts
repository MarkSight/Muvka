import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { respondToPromptGeneration } from "@/lib/server/promptGenerationResponse";
import { assets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Adapter over the standard prompt service — see promptGenerationResponse.ts. */
export async function POST(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; assetId: string }> },
) {
  const { projectId, assetId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const asset = db
    .select()
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.id, assetId)))
    .get();
  if (!asset) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return respondToPromptGeneration(db, taskCenter, projectId, {
    target: { kind: "asset", id: assetId },
    mode: asset.prompt.trim() ? "regenerate" : "generate",
  });
}
