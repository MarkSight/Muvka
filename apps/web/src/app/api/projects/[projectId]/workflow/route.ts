import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readProjectWorkflowView } from "@/lib/server/projectWorkflowView";
import { NextResponse } from "next/server";

export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  return NextResponse.json({ workflow: readProjectWorkflowView(serverContext().db, projectId) });
}
