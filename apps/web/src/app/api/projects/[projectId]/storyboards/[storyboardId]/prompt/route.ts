import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { enqueueObjectPromptGeneration } from "@/lib/server/promptGeneration";
import { storyboards } from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; storyboardId: string }> },
) {
  const { projectId, storyboardId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { db, taskCenter } = serverContext();
  const storyboard = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!storyboard) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, {
    target: { kind: "storyboard", id: storyboardId },
    mode: storyboard.visualPrompt.trim() ? "regenerate" : "generate",
  });
  return NextResponse.json({
    taskId: result.task.id,
    state: result.task.state,
    reused: result.reused,
  });
}
