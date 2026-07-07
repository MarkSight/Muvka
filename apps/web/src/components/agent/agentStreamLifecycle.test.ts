import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string) {
  return readFileSync(join(root, path), "utf8");
}

describe("agent stream lifecycle", () => {
  it("does not abort the server turn just because the browser stream disconnects", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).not.toContain('req.signal.addEventListener("abort", () => turn.abort())');
    expect(route).toContain("export async function DELETE");
  });

  it("sends an explicit cancel request before stopping the local chat stream", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("cancelAgentTurn");
    expect(component).toContain('method: "DELETE"');
    expect(component).toContain("onStop={cancelAgentTurn}");
  });

  it("never lets the canvas command bar submit or cancel without an exact conversation id", () => {
    const component = source("src/components/canvas/InfiniteCanvas.tsx");

    expect(component).toContain("agentConversations.ensureActiveSession");
    expect(component).toContain("body: { sessionId }");
    expect(component).toContain(
      "`/api/projects/${projectId}/agent/stream?sessionId=${encodeURIComponent(sessionId)}`",
    );
    expect(component).not.toContain(
      'api(`/api/projects/${projectId}/agent/stream`, { method: "DELETE" })',
    );
  });

  it("stops a running conversation before deleting its durable state", () => {
    const route = source(
      "src/app/api/projects/[projectId]/agent/conversations/[sessionId]/route.ts",
    );

    expect(route).toContain("await agentTurnRegistry.cancelAndWait(projectId, sessionId)");
    const handler = route.slice(route.indexOf("export async function DELETE"));
    expect(handler.indexOf("cancelAndWait")).toBeLessThan(
      handler.indexOf("deleteAgentConversation("),
    );
  });

  it("forwards final assistant text events when a client cannot stream deltas", () => {
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(writer).toContain('case "assistant_text"');
    expect(writer).toContain("writeTextDelta(writer, state, event.text)");
  });

  it("re-attaches to an in-flight turn via a resumable GET stream", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    // resumeStream() issues GET ?chatId=<sessionId>; the handler replays
    // the live event buffer and tails the rest until the turn settles.
    expect(route).toContain("export async function GET");
    expect(route).toContain('searchParams.get("chatId")');
    expect(route).toContain("agentTurnRegistry.attach");
    expect(route).toContain("turn.settled");
  });

  it("resumes the chat against the conversation id so it reconnects to the right turn", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("resumeStream");
    expect(component).toContain("id: sessionId ?? undefined");
    // The v5 default reconnect endpoint differs — we must keep GET ?chatId=.
    expect(component).toContain("prepareReconnectToStreamRequest");
    expect(component).toContain("?chatId=");
  });

  it("keeps an explicit route decision for every agent session event family", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).toContain("STREAM_EVENT_ROUTE_DECISIONS");
    for (const eventType of [
      "turn_started",
      "assistant_delta",
      "assistant_text",
      "reasoning_delta",
      "tool_call",
      "tool_result",
      "approval",
      "usage",
      "state_changed",
      "user_question",
      "compressed",
      "prewarmed",
    ]) {
      expect(route).toContain(`${eventType}:`);
    }
  });

  it("persists each visible transcript event before buffering and streaming it", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const handler = route.slice(
      route.indexOf("const handler ="),
      route.indexOf("const unsubscribe = session.subscribe(handler)"),
    );

    expect(handler.indexOf("transcriptPersistence.record")).toBeGreaterThanOrEqual(0);
    expect(handler.indexOf("agentTurnRegistry.record")).toBeGreaterThan(
      handler.indexOf("transcriptPersistence.record"),
    );
    expect(handler.indexOf("writeAgentStreamEvent")).toBeGreaterThan(
      handler.indexOf("agentTurnRegistry.record"),
    );
  });

  it("keeps approval events in the shared stream writer path for post and resume", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(route).toContain('approval: "serialize"');
    expect(writer).toContain('case "approval"');
    expect(writer).toContain("toAgentApprovalDataPart");
  });

  it("persists accumulated usage before every terminal transcript outcome", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const execute = route.slice(
      route.indexOf("async execute({ writer })"),
      route.indexOf("onError("),
    );

    expect(execute).toContain("persistUsage()");
    expect(execute.indexOf("const persistUsage")).toBeLessThan(
      execute.indexOf("await auditOwner.runInTrace(auditTrace, () =>"),
    );
    const catchBlock = execute.slice(execute.indexOf("} catch (err)"));
    expect(catchBlock.indexOf("persistUsage()")).toBeGreaterThanOrEqual(0);
    expect(catchBlock.indexOf("persistUsage()")).toBeLessThan(
      catchBlock.indexOf("transcriptPersistence.finish"),
    );
  });

  it("removes a superseded queued turn and settles only after runtime cleanup", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");
    const execute = route.slice(
      route.indexOf("async execute({ writer })"),
      route.indexOf("onError("),
    );
    const abortedBeforeStart = execute.slice(
      execute.indexOf("if (turn.signal.aborted)"),
      execute.indexOf("const state ="),
    );
    const finallyBlock = execute.slice(execute.indexOf("} finally {"));

    expect(abortedBeforeStart).toContain(
      "agentTurnRegistry.finish(projectId, session.sessionId, turn)",
    );
    expect(finallyBlock.indexOf("agentTurnRegistry.finish")).toBeLessThan(
      finallyBlock.indexOf("release()"),
    );
  });

  it("suppresses assistant_text when streaming deltas were already forwarded to avoid doubling", () => {
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(writer).toContain("sawAssistantDelta");
    // The assistant_text branch must check the flag before writing
    const textCase = writer.slice(
      writer.indexOf('case "assistant_text":'),
      writer.indexOf('case "reasoning_delta":'),
    );
    expect(textCase).toContain("state.sawAssistantDelta");
    expect(textCase).toContain("if (!state.sawAssistantDelta)");
  });

  it("persists the unsent draft under a stable scope so it survives navigation", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("agentDraft:");
    expect(component).toContain("localStorage.setItem(draftKey");
    expect(component).toContain("localStorage.removeItem(draftKey)");
    // The draft must be keyed on the stable host scope, NOT the server-resolved
    // sessionId (which the server re-mints on every fetch until a turn persists).
    expect(component).toContain("draftScope");
    expect(component).toContain("`agentDraft:${projectId}:${draftScope}`");
  });

  it("only applies a durable history revision after local streaming settles", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("setMessages(toUIMessages(initialMessages))");
    expect(component).toContain("shouldApplyHistorySnapshot");
    expect(component).toContain("localTurnStartedRevisionRef");
    expect(component).toContain("historyRevision");
  });
});
