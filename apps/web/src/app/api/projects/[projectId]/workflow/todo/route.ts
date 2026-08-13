import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { computeWorkflowTodo, readWorkflowSession } from "@/lib/server/workflowGuide";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const db = serverContext().db;
    const session = readWorkflowSession(db, projectId);
    return NextResponse.json(computeWorkflowTodo(db, projectId, session.trackModeByEpisode));
  } catch {
    return NextResponse.json({ error: "workflow_todo_unavailable" }, { status: 500 });
  }
}
