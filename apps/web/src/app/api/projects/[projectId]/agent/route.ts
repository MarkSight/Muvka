import {
  AgentSessionNotFoundError,
  getAgentSession,
  loadAgentTranscript,
  saveAgentSession,
  saveAgentTranscript,
} from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
import { finishAgentTranscriptTurn } from "@/lib/server/agentTranscript";
import { serverContext } from "@/lib/server/context";
import { requireProject } from "@/lib/server/guard";
import { buildProjectAgentTurnContext } from "@/lib/server/promptInjectionPolicy";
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

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });

  try {
    const { db } = serverContext();
    const { session, idle } = getAgentSession(projectId);
    const reply = await session.send(parsed.data.message, {
      context: buildProjectAgentTurnContext(db, projectId),
    });
    saveAgentSession(projectId, session.sessionId, {
      makeActive: true,
      firstUserText: parsed.data.message,
    });
    idle.touch(); // reset idle clock → compression/pre-warm happens during quiet time
    return NextResponse.json({ reply });
  } catch (err) {
    console.error("agent turn failed:", err);
    const message = err instanceof Error ? err.message : "agent_error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
