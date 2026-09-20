import {
  AgentSessionNotFoundError,
  getAgentSession,
  loadAgentTranscript,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { finishAgentTranscriptTurn } from "@/lib/server/agentTranscript";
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
import { normalizeSdkErrorCode } from "@markartland/agent";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({ message: z.string().min(1) });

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
  // While active, the durable user message forms the baseline and the resume
  // stream owns current assistant parts. Once settled, history returns the
  // complete durable transcript.
  return NextResponse.json({
    sessionId: session.sessionId,
    activeTurn: activeTurn
      ? { sessionId: session.sessionId, startedAt: activeTurn.startedAt }
      : null,
    messages:
      activeTurn && transcript.turn
        ? transcript.messages.filter(
            (message) =>
              !(
                message.role === "assistant" &&
                message.id.startsWith(`${transcript.turn?.id}-assistant`)
              ),
          )
        : transcript.messages,
    pendingQuestion: transcript.pendingUserQuestion,
    turn: transcript.turn,
    revision: transcript.revision,
  });
}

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
  const auditTrace = auditOwner.openTrace({
    kind: "chat_turn",
    projectId,
    sessionId: session.sessionId,
    userText: parsed.data.message,
    // Record the single global default this turn resolves to (matches the model
    // session.send resolves via resolveModel) so audit == runtime.
    model: defaultTextModelName(db, projectId) ?? undefined,
  });
  const auditTurn = createAuditTurnListener(auditOwner, auditTrace);
  const unsubscribeAudit = session.subscribe(auditTurn.listener);
  try {
    const reply = await auditOwner.runInTrace(auditTrace, () =>
      session.send(parsed.data.message, {
        context: buildProjectAgentTurnContext(db, projectId),
      }),
    );
    saveAgentSession(projectId, session.sessionId, {
      makeActive: true,
      firstUserText: parsed.data.message,
    });
    idle.touch(); // reset idle clock → compression/pre-warm happens during quiet time
    auditTurn.finalizeStreamedText();
    auditOwner.closeTrace(auditTrace, { status: "completed" });
    return NextResponse.json({ reply });
  } catch (err) {
    console.error("[agent-turn] agent turn failed:", err);
    const message = normalizeSdkErrorCode(err, false);
    auditTurn.finalizeStreamedText();
    auditOwner.closeTrace(auditTrace, { status: "failed", error: message });
    return NextResponse.json({ error: message }, { status: 500 });
  } finally {
    unsubscribeAudit();
  }
}
