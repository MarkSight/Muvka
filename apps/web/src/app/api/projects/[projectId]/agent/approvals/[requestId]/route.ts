/**
 * Agent 工具审批的决策入口：把审批卡片上的「批准/拒绝」落到审批凭证和会话转写上。
 *
 * 数据通道：前端审批卡片 → 本路由 → `approvalHost`（凭证状态机）与 `agent`（会话、转写）。
 * 隔离：`requireProject` + `currentUserId`；`decideApproval` 再按 `projectId` 校验凭证归属，
 * 别的项目的 requestId 拿不到凭证。
 * 不变量：
 *   1. 批准路径自己持有一轮（`beginIfIdle`），直到续写结束才 `release()`；会话已有活动轮次时
 *      返回 409 `agent_turn_busy`，不抢正在跑的那一轮；
 *   2. 凭证一次性：执行完批准的工具就消费，工具抛错也消费；
 *   3. 审批行已是终态、会话却拿不到时，先消费凭证并落一条 failed 转写再抛，不留「已批准但永远
 *      执行不了」的凭证。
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
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { truncateAgentResult } from "@/lib/server/agentStreamWriter";
import { createAgentTranscriptPersistence } from "@/lib/server/agentTranscriptStore";
import { ApprovalDecisionError, consumeApproval, decideApproval } from "@/lib/server/approvalHost";
import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { LOGIN_BODY_MAX_BYTES, RequestBodyError, readJsonBody } from "@/lib/server/requestSecurity";
import { type SessionEvent, isToolResultError } from "@markartland/agent";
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
 * 成功：拒绝返回 `{ status: denied }`；批准返回带 `status`（`approved` 或 `waiting_input`）、
 * `result` 与可选 `continuation` 的对象，`continuation` 只在模型续写产出文本时出现。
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
    const controller = new AbortController();
    let release!: () => void;
    const settled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const activeTurn = agentTurnRegistry.beginIfIdle({
      projectId,
      sessionId: session.sessionId,
      controller,
      settled,
    });
    if (!activeTurn) {
      consumeApproval(db, credential);
      recordAgentApprovalDecision(projectId, credential, {
        finishState: "failed",
        finishError: "agent_turn_busy",
      });
      throw new ApprovalDecisionError("agent_turn_busy", 409);
    }
    let unsubscribe: (() => void) | undefined;
    let transcriptPersistence: ReturnType<typeof createAgentTranscriptPersistence> | null = null;
    let result: unknown;
    let continuation = "";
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
        session.clearPendingApproval(credential.toolCallId, credential.turnId);
        transcriptPersistence.finish({
          state: "failed",
          error: "approved_tool_rejected",
          finishedAt: Date.now(),
        });
        return NextResponse.json({ status: "failed", result }, { status: 409 });
      }
      continuation = await session.send("", {
        authenticatedActorId: actorId,
        signal: controller.signal,
        turnId: credential.turnId,
        resumeAfterApproval: true,
      });
      saveAgentSession(projectId, session.sessionId, { makeActive: true });
      const waitingForInput = transcriptPersistence.snapshot().turn?.state === "waiting_input";
      if (waitingForInput) transcriptPersistence.flush();
      else transcriptPersistence.finish({ state: "completed", finishedAt: Date.now() });
    } catch (error) {
      transcriptPersistence?.finish({
        state: "failed",
        finishedAt: Date.now(),
        error: error instanceof Error ? error.message : "approval_continuation_failed",
      });
      throw error;
    } finally {
      unsubscribe?.();
      agentTurnRegistry.finish(projectId, session.sessionId, controller);
      release();
    }
    return NextResponse.json({
      status:
        transcriptPersistence?.snapshot().turn?.state === "waiting_input"
          ? "waiting_input"
          : "approved",
      result,
      ...(continuation ? { continuation } : {}),
    });
  } catch (error) {
    if (error instanceof ApprovalDecisionError) {
      return NextResponse.json({ error: error.code }, { status: error.status });
    }
    throw error;
  }
}
