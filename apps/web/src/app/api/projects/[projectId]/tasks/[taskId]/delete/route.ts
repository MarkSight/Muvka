import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string; taskId: string }> };

/** Remove a settled task row from the queue history (failed-task delete entry). */
export async function POST(_req: Request, ctx: Params) {
  const { projectId, taskId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { taskCenter } = serverContext();
  const deleted = taskCenter.remove(taskId, projectId);
  if (!deleted) return NextResponse.json({ error: "not_found" }, { status: 404 });
  return NextResponse.json({ deleted: true });
}
