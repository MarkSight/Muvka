import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { withDisplayTaskModels } from "@/lib/server/taskPresentation";
import { NextResponse } from "next/server";

export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const { db, taskCenter } = serverContext();
  const rows = taskCenter
    .list(projectId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 200);
  return NextResponse.json({ tasks: withDisplayTaskModels(db, projectId, rows) });
}

export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const body = (await readJsonBodyOrNull(req)) as { action?: string };
  if (body.action !== "cancel_unfinished") {
    return NextResponse.json({ error: "unsupported_action" }, { status: 400 });
  }
  const { taskCenter } = serverContext();
  return NextResponse.json(taskCenter.cancelAll(projectId));
}
