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

  it("forwards final assistant text events when a client cannot stream deltas", () => {
    const writer = source("src/lib/server/agentStreamWriter.ts");

    expect(writer).toContain('case "assistant_text"');
    expect(writer).toContain('formatDataStreamPart("text", event.text)');
  });

  it("re-attaches to an in-flight turn via a resumable GET stream", () => {
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    // experimental_resume() issues GET ?chatId=<sessionId>; the handler replays
    // the live event buffer and tails the rest until the turn settles.
    expect(route).toContain("export async function GET");
    expect(route).toContain('searchParams.get("chatId")');
    expect(route).toContain("agentTurnRegistry.attach");
    expect(route).toContain("turn.settled");
  });

  it("resumes the chat against the conversation id so it reconnects to the right turn", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("experimental_resume");
    expect(component).toContain("id: sessionId ?? undefined");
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
      "usage",
      "state_changed",
      "user_question",
      "compressed",
      "prewarmed",
    ]) {
      expect(route).toContain(`${eventType}:`);
    }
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

  it("synchronizes initialMessages with setMessages when not localStreaming", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("setMessages(initialMessages as Message[])");
    expect(component).toContain('if (status !== "submitted" && status !== "streaming")');
  });
});
