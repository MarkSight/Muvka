import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { enqueueObjectPromptGeneration } from "@/lib/server/promptGeneration";
import { derivedAssets } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; derivedId: string }> },
) {
  const { projectId, derivedId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const derived = db
    .select()
    .from(derivedAssets)
    .where(and(eq(derivedAssets.projectId, projectId), eq(derivedAssets.id, derivedId)))
    .get();
  if (!derived) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, {
    target: { kind: "derived_asset", id: derivedId },
    mode: derived.prompt.trim() ? "regenerate" : "generate",
  });
  return NextResponse.json({
    taskId: result.task.id,
    state: result.task.state,
    reused: result.reused,
  });
}
