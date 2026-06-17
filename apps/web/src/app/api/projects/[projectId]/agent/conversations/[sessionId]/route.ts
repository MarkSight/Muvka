import { deleteAgentConversation } from "@/lib/server/agent";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

export async function DELETE(
  _req: Request,
  ctx: { params: Promise<{ projectId: string; sessionId: string }> },
) {
  const { projectId, sessionId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  deleteAgentConversation(projectId, sessionId);
  return NextResponse.json({ ok: true });
}
