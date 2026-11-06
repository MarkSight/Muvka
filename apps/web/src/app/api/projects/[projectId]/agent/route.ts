/**
 * 非流式的 Agent 对话入口：发一条消息等完整回复（POST），以及读会话历史快照（GET）。
 *
 * 数据通道：`agent`（会话运行时）与 `audit`（每轮一条 trace）→ 本路由 → 对话面板；
 * 流式对话走 `agent/stream/route.ts`，本文件是它的同步兜底面。
 * 隔离：`requireProject`；会话必须属于该项目，否则按不存在处理。
 * 边界：转写、压缩、标题与审计都归各自的 owner，本文件只组装项目上下文、控制一轮的生命周期。
 * 不变量：
 *   1. 每轮开一个 `chat_turn` 审计 trace，成功与失败都要 `closeTrace`；
 *   2. GET 发现「注册表里没有活动轮次、转写却还写着 `running`」时把它收口成 `interrupted`，
 *      这是上一次进程在轮次中途退出的痕迹；
 *   3. 准入只走 `acquireAgentTurnLease`，收尾只走 `afterAgentTurn`（先释放租约再续跑排队），
 *      任何路径都不顶掉别人的轮次。
 */

import {
  AgentSessionNotFoundError,
  getAgentSession,
  loadAgentTranscript,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import { acquireAgentTurnLease, agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { messageActionAvailability } from "@/lib/server/agentHistoryAnchors";
import { finishAgentTranscriptTurn, transcriptMessageTurnId } from "@/lib/server/agentTranscript";
import { type AgentTurnOutcome, afterAgentTurn } from "@/lib/server/agentTurnRunner";
import { auditOwner } from "@/lib/server/audit/auditOwner";
import { createAuditTurnListener } from "@/lib/server/audit/auditTurn";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { defaultTextModelName } from "@/lib/server/llm";
import { buildProjectAgentTurnContext } from "@/lib/server/promptInjectionPolicy";
import {
  API_MUTATION_MAX_BYTES,
  RequestBodyError,
  readJsonBody,
} from "@/lib/server/requestSecurity";
import { normalizeSdkErrorCode } from "@muvka/agent";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 非流式对话的请求体：一条非空消息；附件与项目上下文由前端另行携带，本入口不接。 */
const Body = z.object({ message: z.string().min(1) });

/**
 * 读会话历史快照（一次性 JSON，不是 SSE）。
 *
 * 鉴权与隔离：`requireProject`；`getAgentSession(projectId, sessionId)` 校验会话归属，query 不带
 * `sessionId` 时取项目活跃会话。
 * 输入：query `sessionId`（可选）。
 * 成功：`{sessionId, activeTurn, messages, pendingQuestion, turn, revision}`；`activeTurn` 为 null
 * 表示会话空闲，否则带 `startedAt` 与 `phase`（`running` / `compressing`）；每条用户首条消息与每轮最后一条
 * 助手消息附 `actions: { edit | branch: true | 不可用原因 }`，其余消息不带。
 * 错误：项目不可见、会话不存在或不属于本项目都是 404 `not_found`。
 * 副作用：唯一一处是崩溃收口——没有活动轮次但转写仍是 `running` 时，改写为 `interrupted` 并落库。
 */
export async function GET(_req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const url = new URL(_req.url);
  const sessionId = url.searchParams.get("sessionId");
  let session: ReturnType<typeof getAgentSession>["session"];
  try {
    ({ session } = getAgentSession(projectId, sessionId));
  } catch (error) {
    if (error instanceof AgentSessionNotFoundError) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    throw error;
  }
  const activeTurn = agentTurnRegistry.snapshot(projectId, session.sessionId);
  let transcript = loadAgentTranscript(projectId, session.sessionId, session.visibleHistory());
  if (!activeTurn && transcript.turn?.state === "running") {
    transcript = finishAgentTranscriptTurn(transcript, {
      state: "interrupted",
      finishedAt: Date.now(),
    });
    saveAgentTranscript(projectId, session.sessionId, transcript);
  }
  // 轮次进行中：以持久化的用户消息为基线，本轮助手回复与本轮引导由重连流回放（引导事件在缓冲里），
  // 历史里再留一份会重复；轮次结束后，历史返回完整的持久化转写。
  const activeTurnId = activeTurn ? transcript.turn?.id : undefined;
  const actions = messageActionAvailability(session.history, transcript);
  const messages = transcript.messages
    .filter(
      (message) =>
        !(
          activeTurnId &&
          ((message.role === "assistant" && message.id.startsWith(`${activeTurnId}-assistant`)) ||
            (message.origin === "steer" && transcriptMessageTurnId(message) === activeTurnId))
        ),
    )
    .map((message) => {
      const available = actions.get(message.id);
      return available ? { ...message, actions: available } : message;
    });
  return NextResponse.json({
    sessionId: session.sessionId,
    activeTurn: activeTurn
      ? { sessionId: session.sessionId, startedAt: activeTurn.startedAt, phase: activeTurn.phase }
      : null,
    messages,
    pendingQuestion: transcript.pendingUserQuestion,
    turn: transcript.turn,
    revision: transcript.revision,
  });
}

/**
 * 发一条消息并等完整回复（同步版；流式版见 `agent/stream/route.ts`）。
 *
 * 鉴权与隔离：`requireProject`；会话取项目当前活跃会话，不接受客户端指定 sessionId。
 * 输入：body 由 `Body` 校验（`message` 至少 1 字符），上限 `API_MUTATION_MAX_BYTES`（32 MiB）。
 * 成功：`{reply}`；同时落转写、把会话设为活跃，并重置空闲时钟（压缩与预热留到安静期做）。
 * 错误：body 不合法 400 `invalid_input`（带 `fields`）；读取超限按 `RequestBodyError` 的状态返回；
 * 轮次失败 500 `{error}`，code 由 `normalizeSdkErrorCode` 归一。
 * 副作用：写转写与会话行，开一条审计 trace；轮次里的工具可能创建任务或改业务数据。
 * 并发：与流式/审批共享同一会话租约；忙时返回 409，取消后等结算才能开始下一轮。
 */
export async function POST(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });

  let raw: unknown;
  try {
    raw = await readJsonBody(req, API_MUTATION_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError)
      return NextResponse.json({ error: error.code }, { status: error.status });
    throw error;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  const { db } = serverContext();
  const { session, idle } = getAgentSession(projectId);
  const lease = acquireAgentTurnLease(projectId, session.sessionId);
  if (!lease) return NextResponse.json({ error: "agent_turn_busy" }, { status: 409 });
  const { controller } = lease;
  let unsubscribeAudit: (() => void) | undefined;
  let outcome: AgentTurnOutcome = "failed";
  try {
    const auditTrace = auditOwner.openTrace({
      kind: "chat_turn",
      projectId,
      sessionId: session.sessionId,
      userText: parsed.data.message,
      // 记下本轮解析出来的单一全局默认模型（与 session.send 内部 resolveModel 的结果一致），
      // 让审计与运行对得上。
      model: defaultTextModelName(db, projectId) ?? undefined,
    });
    const auditTurn = createAuditTurnListener(auditOwner, auditTrace);
    unsubscribeAudit = session.subscribe((event) => {
      agentTurnRegistry.record(projectId, session.sessionId, event);
      auditTurn.listener(event);
    });
    try {
      const reply = await auditOwner.runInTrace(auditTrace, () =>
        session.send(parsed.data.message, {
          authenticatedActorId: project.userId,
          signal: controller.signal,
          turnId: lease.turnId,
          context: buildProjectAgentTurnContext(db, projectId),
        }),
      );
      saveAgentSession(projectId, session.sessionId, {
        makeActive: true,
        firstUserText: parsed.data.message,
      });
      idle.touch(); // 重置空闲计时，压缩与预热留到安静期做
      auditTurn.finalizeStreamedText();
      auditOwner.closeTrace(auditTrace, { status: "completed" });
      outcome = "completed";
      return NextResponse.json({ reply });
    } catch (err) {
      console.error("[agent-turn] agent turn failed:", err);
      const message = normalizeSdkErrorCode(err, false);
      outcome = abortOutcome(controller) ?? "failed";
      // 已持有会话租约：落下失败检查点与草稿后才允许替代者开始，避免后续保存截掉新历史。
      try {
        saveAgentSession(projectId, session.sessionId, {
          makeActive: true,
          firstUserText: parsed.data.message,
        });
      } catch (saveError) {
        console.error("[agent-turn] failed to save interrupted history:", saveError);
      }
      auditTurn.finalizeStreamedText();
      auditOwner.closeTrace(auditTrace, { status: "failed", error: message });
      return NextResponse.json({ error: message }, { status: 500 });
    } finally {
      unsubscribeAudit?.();
    }
  } finally {
    // 初始化/审计同步失败也必须释放租约，流式替代者才能等到 settled；
    // 续跑排队失败不能把已经成功的回复变成 500，只记日志。
    try {
      afterAgentTurn({ lease, outcome, persistence: null });
    } catch (error) {
      console.error("[agent-turn] after-turn queue handling failed:", error);
    } finally {
      lease.release();
    }
  }
}

/** 轮次被 abort 时的归类：取消原因含 cancelled 是用户取消，其余 abort 算中断；没被 abort 返回 null。 */
function abortOutcome(controller: AbortController): "cancelled" | "interrupted" | null {
  if (!controller.signal.aborted) return null;
  const reason = controller.signal.reason;
  return reason instanceof Error && /cancelled/i.test(`${reason.name} ${reason.message}`)
    ? "cancelled"
    : "interrupted";
}
