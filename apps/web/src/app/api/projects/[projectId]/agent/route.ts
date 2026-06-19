import { getAgentSession, saveAgentSession } from "@/lib/server/agent";
import { agentTurnRegistry } from "@/lib/server/agentConversationRuntime";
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
  const { session } = getAgentSession(projectId, sessionId);
  const activeTurn = agentTurnRegistry.snapshot(projectId, session.sessionId);
  // Return only COMMITTED history. The in-flight assistant message (reasoning,
  // tool rounds, partial text) is owned by the resumable stream — the client
  // re-attaches via experimental_resume() when activeTurn is present, so the
  // history payload must not also contain a synthetic copy or it would render
  // twice.
  return NextResponse.json({
    sessionId: session.sessionId,
    activeTurn: activeTurn
      ? { sessionId: session.sessionId, startedAt: activeTurn.startedAt }
      : null,
    messages: session.visibleHistory(),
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
