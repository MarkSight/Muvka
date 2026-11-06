/**
 * Agent 排队输入的读取与入队：回合运行期间用户追加的原话，在服务端持久化排队。
 *
 * 数据通道：对话面板 → 本路由 → `agentQueueCommands`（唯一写 owner）；回合内由 `takeSteering` 取出引导，
 * 回合结束后由 `afterAgentTurn` 续跑（设计 D-1002 / D-1004）。
 * 隔离：`requireProject`；会话必须属于该项目，否则 404 `not_found`，不泄漏别的项目的会话是否存在。
 * 不变量：入队的「检查活动轮次 → 插入」之间没有 await，与回合结束时的「finish → 取出 → 开租约」
 * 同在单线程同步临界区里互斥，所以不会出现「入队成功但无人续跑」。
 */

import { containsAgentMention } from "@/lib/agentMentionSyntax";
import { AgentSessionNotFoundError, getAgentSession } from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { AgentTurnContextSchema } from "@/lib/server/agentTurnRunner";
import { serverContext } from "@/lib/server/context";
import { enqueueAgentInput, listAgentQueue } from "@/lib/server/dataObjects/agentQueueCommands";
import { requireProject } from "@/lib/server/guard";
import { RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 入队请求体上限：正文最多 16,000 字符，再留出模型 / 上下文字段的余量。 */
const QUEUE_BODY_MAX_BYTES = 256 * 1024;

/** 严格模式：附件等未声明字段直接 400（排队只收纯文字，附件与提及等回合结束再发）。 */
const EnqueueBody = z
  .object({
    sessionId: z.string().min(1),
    text: z.string(),
    /** 对话框的模型覆盖（`provider::model`）；null = 用默认模型。 */
    model: z.string().nullable().optional(),
    effort: z.string().optional(),
    /** 入队时的界面上下文，与流式 POST 同一 schema；续跑回合用它拼项目上下文。 */
    context: AgentTurnContextSchema.optional(),
  })
  .strict();

/** 会话必须属于本项目；不属于时返回 false。 */
function sessionExists(projectId: string, sessionId: string): boolean {
  try {
    getAgentSession(projectId, sessionId);
    return true;
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) return false;
    throw error;
  }
}

/**
 * 读会话的排队条目与轮次状态。
 *
 * 鉴权与隔离：`requireProject`；`sessionId` 必须属于该项目。
 * 输入：query `sessionId` 必填。
 * 成功：`{ items, turn: { active, phase } }`，`phase` 为 `running` / `compressing`，空闲时 `active=false` 且 `phase=null`。
 * 错误：缺 `sessionId` 400 `session_id_required`；项目或会话不可见 404 `not_found`。
 * 副作用：无。
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const sessionId = new URL(req.url).searchParams.get("sessionId");
  if (!sessionId) return NextResponse.json({ error: "session_id_required" }, { status: 400 });
  if (!sessionExists(projectId, sessionId)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const turn = agentTurnRegistry.snapshot(projectId, sessionId);
  return NextResponse.json({
    items: listAgentQueue(serverContext().db, { projectId, sessionId }),
    turn: { active: turn !== null, phase: turn?.phase ?? null },
  });
}

/**
 * 入队一条用户原话（回合运行期间）。
 *
 * 鉴权与隔离：`requireProject`（认证用户记为续跑回合的身份，不取请求体）；会话必须属于该项目。
 * 输入：body 由 `EnqueueBody` 校验（严格，含附件字段即 400）。
 * 成功：201 `{ item }`（`id`、`text`、`steer`、`createdAt`）。
 * 错误：400 `invalid_input` / `empty_message` / `text_too_long` / `queue_text_only`（含 @ 提及）；
 * 404 `not_found`；409 `agent_turn_idle`（会话空闲，客户端改为直接发送）/ `agent_compressing`
 * （压缩会重建历史，期间不收排队）/ `agent_queue_full`。
 * 副作用：写一行 `agent_queued_inputs`。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let raw: unknown;
  try {
    raw = await readJsonBody(req, QUEUE_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError)
      return NextResponse.json({ error: error.code }, { status: error.status });
    throw error;
  }
  const parsed = EnqueueBody.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const { sessionId, text } = parsed.data;
  if (!text.trim()) return NextResponse.json({ error: "empty_message" }, { status: 400 });
  if (containsAgentMention(text)) {
    return NextResponse.json({ error: "queue_text_only" }, { status: 400 });
  }
  if (!sessionExists(projectId, sessionId)) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // 以下到插入之间不得有 await：与回合收尾的同步临界区互斥
  const turn = agentTurnRegistry.snapshot(projectId, sessionId);
  if (!turn) return NextResponse.json({ error: "agent_turn_idle" }, { status: 409 });
  if (turn.phase === "compressing") {
    return NextResponse.json({ error: "agent_compressing" }, { status: 409 });
  }
  const result = enqueueAgentInput(serverContext().db, {
    projectId,
    sessionId,
    actorId: project.userId,
    text,
    model: parsed.data.model ?? null,
    effort: parsed.data.effort ?? null,
    context: parsed.data.context,
  });
  if (result.ok) return NextResponse.json({ item: result.value }, { status: 201 });
  const reason = (result.details as { reason?: string } | undefined)?.reason;
  if (result.code === "not_found")
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (result.code === "operation_failed" && reason === "agent_queue_full") {
    return NextResponse.json({ error: "agent_queue_full" }, { status: 409 });
  }
  return NextResponse.json({ error: reason ?? "invalid_input" }, { status: 400 });
}
