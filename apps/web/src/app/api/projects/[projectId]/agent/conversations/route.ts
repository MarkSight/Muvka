/**
 * Agent 会话侧栏的数据入口：项目下最近的会话列表，以及新建一条空会话。
 *
 * 数据通道：`agentConversations`（会话行 + 活跃会话指针）→ 本路由 → 会话侧栏。
 * 隔离：`requireProject`；列表与新建都只带 `projectId`，不接受客户端指定 userId。
 * 边界：转写内容和标题怎么算由 `agentConversations` 决定，本文件只钳制分页参数。
 */

import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import {
  createAgentConversation,
  getActiveAgentSessionId,
  listAgentConversations,
} from "@/lib/server/agentConversations";
import { requireProject } from "@/lib/server/guard";
import { NextResponse } from "next/server";

/**
 * 列会话，并给出项目的活跃会话 id。
 *
 * 鉴权与隔离：`requireProject`，只按项目过滤。
 * 输入：query 只有 `offset`、`limit` 两个裸数字，没有 schema；`limit` 钳在 1～100，缺省 5。
 * 成功：`{activeSessionId, conversations, hasMore}`，按最后消息时间倒序；`activeSessionId` 为
 * null 表示项目还没有会话；每项合并进程内注册表的 `active`（该会话此刻有轮次在跑，通知用）。
 * 错误：项目不可见 404 `not_found`。
 * 副作用：无。注意 `hasMore` 只表示本页取满（可能还有下一页），不是精确计数。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(req.url);
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 5)));
  const conversations = listAgentConversations(projectId, offset, limit).map((conversation) => ({
    ...conversation,
    active: agentTurnRegistry.snapshot(projectId, conversation.id) !== null,
  }));
  return NextResponse.json({
    activeSessionId: getActiveAgentSessionId(projectId),
    conversations,
    hasMore: conversations.length === limit,
  });
}

/**
 * 新建一条空会话并立即设为活跃。
 *
 * 鉴权与隔离：`requireProject`。
 * 输入：不读 body。
 * 成功：`{sessionId}`；标题留空，等第一轮结束后由摘要补上。
 * 错误：项目不可见 404 `not_found`。
 * 副作用：写一行 `agentSessions`，并把该项目的活跃会话指针指向新会话。
 */
export async function POST(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const sessionId = createAgentConversation(projectId);
  return NextResponse.json({ sessionId });
}
