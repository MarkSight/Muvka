import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { deleteAgentConversation } from "@/lib/server/agentConversations";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; sessionId: string }> },
) {
  const { projectId, sessionId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  await agentTurnRegistry.cancelAndWait(projectId, sessionId);
  if (!deleteAgentConversation(projectId, sessionId)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
