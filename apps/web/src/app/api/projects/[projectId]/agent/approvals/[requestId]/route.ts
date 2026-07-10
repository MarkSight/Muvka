import { executeApprovedAgentTool, recordAgentApprovalDecision } from "@/lib/server/agent";
import { ApprovalDecisionError, consumeApproval, decideApproval } from "@/lib/server/approvalHost";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ decision: z.enum(["approved", "denied"]) });

export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; requestId: string }> },
) {
  const { projectId, requestId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const actorId = await currentUserId();
  if (!actorId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  try {
    const { db } = serverContext();
    const credential = decideApproval(db, requestId, projectId, parsed.data.decision, actorId);
    if (parsed.data.decision === "denied") {
      recordAgentApprovalDecision(projectId, credential);
      return NextResponse.json({ status: "denied" });
    }
    let result: unknown;
    try {
      result = await executeApprovedAgentTool({
        projectId,
        sessionId: credential.sessionId,
        turnId: credential.turnId,
        toolCallId: credential.toolCallId,
        credential,
      });
    } finally {
      consumeApproval(db, credential);
    }
    recordAgentApprovalDecision(projectId, credential);
    return NextResponse.json({ status: "approved", result });
  } catch (error) {
    if (error instanceof ApprovalDecisionError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}
