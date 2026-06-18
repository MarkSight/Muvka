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
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).toContain('case "assistant_text"');
    expect(route).toContain('formatDataStreamPart("text", event.text)');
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
    const route = source("src/app/api/projects/[projectId]/agent/stream/route.ts");

    expect(route).toContain("sawAssistantDelta");
    // The assistant_text branch must check the flag before writing
    const textCase = route.slice(
      route.indexOf('case "assistant_text":'),
      route.indexOf('case "reasoning_delta":'),
    );
    expect(textCase).toContain("sawAssistantDelta");
    expect(textCase).toContain("if (!sawAssistantDelta)");
  });

  it("synchronizes initialMessages with setMessages when not localStreaming", () => {
    const component = source("src/components/agent/AgentConversation.tsx");

    expect(component).toContain("setMessages(initialMessages as Message[])");
    expect(component).toContain('if (status !== "submitted" && status !== "streaming")');
  });
});
