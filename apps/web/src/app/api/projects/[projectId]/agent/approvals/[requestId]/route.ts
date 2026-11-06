/**
 * Agent 工具审批的决策入口：把审批卡片上的「批准/拒绝」落到审批凭证和会话转写上。
 *
 * 数据通道：前端审批卡片 → 本路由 → `approvalHost`（凭证状态机）与 `agent`（会话、转写）。
 * 隔离：`requireProject` + `currentUserId`；`decideApproval` 再按 `projectId` 校验凭证归属，
 * 别的项目的 requestId 拿不到凭证。
 * 不变量：
 *   1. 批准路径经 `acquireAgentTurnLease` 自己持有一轮，直到续写结束才释放（`afterAgentTurn`）；
 *      会话已有活动轮次时返回 409 `agent_turn_busy`，不抢正在跑的那一轮；
 *   2. 凭证一次性：执行完批准的工具就消费，工具抛错也消费；
 *   3. 审批行已是终态、会话却拿不到时，先消费凭证并落一条 failed 转写再抛，不留「已批准但永远
 *      执行不了」的凭证。
 *   4. 续写的事件同时进轮次缓冲（重连能回放）与转写；引导在工具轮边界注入；
 *      用户取消记 `cancelled` 并把排队原话写成「未发送」，其余失败记 `failed`；
 *      续写 completed 后自动续跑排队，响应带 `next`。
 * 时序：执行侧的断线不影响本请求，续写在同一轮次里跑完。
 */

import {
  AgentSessionNotFoundError,
  getAgentSession,
  loadAgentTranscript,
  recordAgentApprovalDecision,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import { acquireAgentTurnLease, agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { truncateAgentResult } from "@/lib/server/agentStreamWriter";
import { createAgentTranscriptPersistence } from "@/lib/server/agentTranscriptStore";
import {
  type AgentTurnOutcome,
  STREAM_EVENT_ROUTE_DECISIONS,
  afterAgentTurn,
} from "@/lib/server/agentTurnRunner";
import { ApprovalDecisionError, consumeApproval, decideApproval } from "@/lib/server/approvalHost";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { consumeSteeringInputs } from "@/lib/server/dataObjects/agentQueueCommands";
import { requireProject } from "@/lib/server/guard";
import { LOGIN_BODY_MAX_BYTES, RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { type SessionEvent, isToolResultError } from "@muvka/agent";
import { NextResponse } from "next/server";
import { z } from "zod";

/** 审批决策的请求体：只有批准与拒绝两种取值。 */
const Body = z.object({ decision: z.enum(["approved", "denied"]) });

/**
 * 落一次工具审批决策。
 *
 * 鉴权与隔离：`requireProject` + `currentUserId`（401 `unauthorized`）；凭证归属由 `decideApproval`
 * 按 `projectId` 判定（不属于本项目 403）。
 * 输入：body 由 `Body` 校验；上限用 `LOGIN_BODY_MAX_BYTES`（16 KiB，审批体只有两个字段）。
 * 成功：拒绝返回 `{ status: denied }`；批准返回带 `status`（`approved`、`waiting_input` 或被用户取消的
 * `cancelled`）、`result` 与可选 `continuation` 的对象，`continuation` 只在模型续写产出文本时出现；
 * 续写完成后若开了排队续跑，附 `next: { turnId }`。
 * 错误：body 不合法 400 `invalid_input`；凭证侧按 `ApprovalDecisionError` 的 code/status 返回
 * （不存在 404、过期或已是终态 409、会话忙 409 `agent_turn_busy`）；其余异常照抛。
 * 副作用与幂等：写审批行与转写行，批准还会继续跑模型一轮；凭证消费是一次性的，重复批准同一
 * requestId 会被状态机拒绝，工具不会执行两次。
 */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ projectId: string; requestId: string }> },
) {
  const { projectId, requestId } = await ctx.params;
  const project = await requireProject(projectId);
  if (!project) return NextResponse.json({ error: "not_found" }, { status: 404 });
  const actorId = await currentUserId();
  if (!actorId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  let raw: unknown;
  try {
    raw = await readJsonBody(req, LOGIN_BODY_MAX_BYTES);
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );

  try {
    const { db } = serverContext();
    const credential = decideApproval(db, requestId, projectId, parsed.data.decision, actorId);
    if (parsed.data.decision === "denied") {
      try {
        getAgentSession(projectId, credential.sessionId).session.clearPendingApproval(
          credential.toolCallId,
          credential.turnId,
        );
      } catch (error) {
        if (!(error instanceof AgentSessionNotFoundError)) throw error;
      }
      recordAgentApprovalDecision(projectId, credential);
      return NextResponse.json({ status: "denied" });
    }

    let session: ReturnType<typeof getAgentSession>["session"];
    try {
      session = getAgentSession(projectId, credential.sessionId).session;
    } catch (error) {
      // 审批行此时已经是终态。先把凭证消费掉并落一条 failed 转写，不然会留下一条「已批准但
      // 永远执行不了、也无法安全重试」的请求。
      consumeApproval(db, credential);
      recordAgentApprovalDecision(projectId, credential, {
        finishState: "failed",
        finishError: error instanceof Error ? error.message : "agent_session_unavailable",
      });
      throw error;
    }

    // 续写期间要一直占着原来那一轮：把批准的工具结果插进会话，再让模型续一轮。
    // 否则这次批准就成了模型看不到结果的游离副作用。
    const lease = acquireAgentTurnLease(projectId, session.sessionId);
    if (!lease) {
      consumeApproval(db, credential);
      recordAgentApprovalDecision(projectId, credential, {
        finishState: "failed",
        finishError: "agent_turn_busy",
      });
      throw new ApprovalDecisionError("agent_turn_busy", 409);
    }
    const { controller } = lease;
    let unsubscribe: (() => void) | undefined;
    let transcriptPersistence: ReturnType<typeof createAgentTranscriptPersistence> | null = null;
    let result: unknown;
    let continuation = "";
    let outcome: AgentTurnOutcome = "failed";
    let cancelled = false;
    let rejected = false;
    let failure: unknown = null;
    try {
      recordAgentApprovalDecision(projectId, credential, { finish: false });
      const persistence = createAgentTranscriptPersistence({
        initial: loadAgentTranscript(projectId, session.sessionId),
        save: (snapshot) => saveAgentTranscript(projectId, session.sessionId, snapshot),
      });
      transcriptPersistence = persistence;
      unsubscribe = session.subscribe((event: SessionEvent) => {
        if (event.type === "usage") return;
        persistence.record(
          event,
          event.type === "tool_result"
            ? { displayToolResult: truncateAgentResult(event.result) }
            : {},
        );
        // 先落转写再进轮次缓冲：中途重连的客户端能回放到续写的全部事件
        if (STREAM_EVENT_ROUTE_DECISIONS[event.type] !== "ignore") {
          agentTurnRegistry.record(projectId, session.sessionId, event);
        }
        // 引导注入：取出、入历史、发事件、两域落库是同一条同步调用链
        if (event.type === "steer_injected") {
          saveAgentSession(projectId, session.sessionId, { makeActive: true });
        }
      });

      try {
        result = await session.executeApprovedTool(
          credential.toolCallId,
          credential.turnId,
          credential,
          actorId,
        );
      } finally {
        // 即使工具在部分副作用之后抛错，审批凭证也是一次性的。
        consumeApproval(db, credential);
      }
      saveAgentSession(projectId, session.sessionId, { makeActive: true });
      if (isToolResultError(result)) {
        // 被拒绝的批准执行不再调用模型；收尾仍走下面统一的 afterAgentTurn 释放租约
        session.clearPendingApproval(credential.toolCallId, credential.turnId);
        transcriptPersistence.finish({
          state: "failed",
          error: "approved_tool_rejected",
          finishedAt: Date.now(),
        });
        rejected = true;
      } else {
        continuation = await session.send("", {
          authenticatedActorId: actorId,
          signal: controller.signal,
          turnId: credential.turnId,
          resumeAfterApproval: true,
          takeSteering: () =>
            consumeSteeringInputs(db, { projectId, sessionId: session.sessionId }),
        });
        saveAgentSession(projectId, session.sessionId, { makeActive: true });
        const waitingForInput = transcriptPersistence.snapshot().turn?.state === "waiting_input";
        if (waitingForInput) {
          transcriptPersistence.flush();
          outcome = "waiting_input";
        } else {
          transcriptPersistence.finish({ state: "completed", finishedAt: Date.now() });
          outcome = "completed";
        }
      }
    } catch (error) {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        cancelled =
          reason instanceof Error && /cancelled/i.test(`${reason.name} ${reason.message}`);
        outcome = cancelled ? "cancelled" : "interrupted";
        transcriptPersistence?.finish({
          state: cancelled ? "cancelled" : "interrupted",
          finishedAt: Date.now(),
        });
        // 被取消不是失败：返回结果让客户端据此收尾；其余中断照常抛出
        if (!cancelled) failure = error;
      } else {
        transcriptPersistence?.finish({
          state: "failed",
          finishedAt: Date.now(),
          error: error instanceof Error ? error.message : "approval_continuation_failed",
        });
        failure = error;
      }
    } finally {
      unsubscribe?.();
    }
    // 收尾：先退订再释放租约并续跑排队；队列处理失败不能把已完成的审批变成失败。
    let next: { turnId: string } | null = null;
    try {
      const started = afterAgentTurn({ lease, outcome, persistence: transcriptPersistence });
      next = started ? { turnId: started.turnId } : null;
    } catch (error) {
      console.error("[agent-turn] after-turn queue handling failed:", error);
    } finally {
      lease.release();
    }
    if (failure) throw failure;
    if (rejected) return NextResponse.json({ status: "failed", result }, { status: 409 });
    if (cancelled) return NextResponse.json({ status: "cancelled" });
    return NextResponse.json({
      status: outcome === "waiting_input" ? "waiting_input" : "approved",
      result,
      ...(continuation ? { continuation } : {}),
      ...(next ? { next } : {}),
    });
  } catch (error) {
    if (error instanceof ApprovalDecisionError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}
