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
import type { SessionEvent } from "@markartland/agent";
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
      // The approval row is already terminal at this point. Consume the
      // credential and persist a failed transcript instead of leaving an
      // approved-but-unexecutable request that can never be retried safely.
      consumeApproval(db, credential);
      recordAgentApprovalDecision(projectId, credential, {
        finishState: "failed",
        finishError: error instanceof Error ? error.message : "agent_session_unavailable",
      });
      throw error;
    }

    // Keep the original turn open while the exact approved tool result is
    // inserted and the model gets one continuation round. This avoids turning
    // an approval into a detached side effect with no model-visible result.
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
        );
      } finally {
        // Approval credentials are single-use even when the tool throws after
        // partially applying its side effect.
        consumeApproval(db, credential);
      }
      saveAgentSession(projectId, session.sessionId, { makeActive: true });
      continuation = await session.send("", {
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
