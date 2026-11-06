/**
 * 立即发送遗留的排队：会话空闲但队列里还有条目时（失败、进程重启后），由用户确认后续跑。
 *
 * 数据通道：对话面板「立即发送」→ 本路由 → `agentTurnRunner.startQueuedAgentTurn`（取租约、取出全部排队、
 * 开一轮无客户端的回合）。
 * 隔离：`requireProject`；会话必须属于该项目，否则 404 `not_found`。
 * 边界：失败 / 中断后不自动重发（等于无人确认地重试同一负载），所以只有用户点击才走到这里。
 */

import { AgentSessionNotFoundError, getAgentSession } from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { startQueuedAgentTurn } from "@/lib/server/agentTurnRunner";
import { serverContext } from "@/lib/server/context";
import { countAgentQueue } from "@/lib/server/dataObjects/agentQueueCommands";
import { requireProject } from "@/lib/server/guard";
import { LOGIN_BODY_MAX_BYTES, RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ sessionId: z.string().min(1) });

/**
 * 续跑一个空闲会话遗留的排队。
 *
 * 鉴权与隔离：`requireProject`。输入：body `{ sessionId }`，上限 16 KiB。
 * 成功：202 `{ turnId }`，回合在后台执行，客户端按 `turnId` 重连。
 * 错误：400 `invalid_input`；404 `not_found`（项目 / 会话）/ `queue_empty`；
 * 409 `agent_turn_busy`（会话已有活动轮次）/ `model_not_configured`（没有可用文本模型，队列保留）。
 * 副作用：取出全部排队并开一轮回合。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  let raw: unknown;
  try {
    raw = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError)
      return NextResponse.json({ error: error.code }, { status: error.status });
    throw error;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { sessionId } = parsed.data;
  try {
    getAgentSession(projectId, sessionId);
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }
  if (countAgentQueue(serverContext().db, { projectId, sessionId }) === 0) {
    return NextResponse.json({ error: "queue_empty" }, { status: 404 });
  }
  if (agentTurnRegistry.snapshot(projectId, sessionId)) {
    return NextResponse.json({ error: "agent_turn_busy" }, { status: 409 });
  }
  const started = startQueuedAgentTurn(projectId, sessionId);
  if (started) return NextResponse.json({ turnId: started.turnId }, { status: 202 });
  // 没开成：要么被同步空窗里抢到租约的请求顶了先，要么没有可用模型（队列保留）
  if (agentTurnRegistry.snapshot(projectId, sessionId)) {
    return NextResponse.json({ error: "agent_turn_busy" }, { status: 409 });
  }
  return NextResponse.json({ error: "model_not_configured", kind: "text" }, { status: 409 });
}
