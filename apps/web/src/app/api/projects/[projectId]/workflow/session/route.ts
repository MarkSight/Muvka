import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import {
  readWorkflowSession,
  workflowAnchorDescription,
  workflowAnchorTargetExists,
  writeWorkflowSession,
} from "@/lib/server/workflowGuide";
import { WorkflowSessionSchema } from "@markartland/shared";
import { NextResponse } from "next/server";

type Params = { params: Promise<{ projectId: string }> };

export async function GET(_req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  try {
    const db = serverContext().db;
    const session = readWorkflowSession(db, projectId);
    return NextResponse.json({
      ...session,
      anchorTargetExists: session.anchor
        ? workflowAnchorTargetExists(db, projectId, session.anchor)
        : true,
      anchorDescription: session.anchor
        ? workflowAnchorDescription(db, projectId, session.anchor)
        : null,
    });
  } catch {
    return NextResponse.json({ error: "workflow_session_unavailable" }, { status: 500 });
  }
}

export async function PUT(req: Request, ctx: Params) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const parsed = WorkflowSessionSchema.partial().safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  try {
    const db = serverContext().db;
    const session = writeWorkflowSession(db, projectId, parsed.data);
    return NextResponse.json({
      ...session,
      anchorTargetExists: session.anchor
        ? workflowAnchorTargetExists(db, projectId, session.anchor)
        : true,
      anchorDescription: session.anchor
        ? workflowAnchorDescription(db, projectId, session.anchor)
        : null,
    });
  } catch {
    return NextResponse.json({ error: "workflow_session_unavailable" }, { status: 500 });
  }
}
