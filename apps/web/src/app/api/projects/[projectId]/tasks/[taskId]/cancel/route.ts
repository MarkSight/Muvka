import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; taskId: string }> };

export async function POST(_req: Request, ctx: Params) {
  const { projectId, taskId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { taskCenter } = serverContext();
  const task = taskCenter.get(taskId);
  if (!task || task.projectId !== projectId) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  taskCenter.cancel(taskId);
  return NextResponse.json({ task: taskCenter.get(taskId) ?? task });
}
