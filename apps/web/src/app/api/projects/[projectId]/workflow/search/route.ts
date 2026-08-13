import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { searchWorkflowObjects } from "@/lib/server/workflowGuide";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

export async function GET(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const query = new URL(req.url).searchParams.get("q") ?? "";
    return NextResponse.json(searchWorkflowObjects(serverContext().db, projectId, query.trim()));
  } catch {
    return NextResponse.json({ error: "workflow_search_unavailable" }, { status: 500 });
  }
}
