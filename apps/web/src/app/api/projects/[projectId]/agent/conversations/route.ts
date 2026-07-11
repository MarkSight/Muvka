import {
  createAgentConversation,
  getActiveAgentSessionId,
  listAgentConversations,
} from "@/lib/server/agentConversations";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 5)));
  const conversations = listAgentConversations(projectId, offset, limit);
  return NextResponse.json({
    activeSessionId: getActiveAgentSessionId(projectId),
    conversations,
    hasMore: conversations.length === limit,
  });
}

export async function POST(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const sessionId = createAgentConversation(projectId);
  return NextResponse.json({ sessionId });
}
