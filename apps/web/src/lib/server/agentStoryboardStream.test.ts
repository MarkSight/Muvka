import type { ToolCall } from "@markartland/agent";
import { describe, expect, it } from "vitest";
import { createAgentStoryboardStreamBridge } from "./agentStoryboardStream";
import { type GenerationStreamEvent, createGenerationStreamRegistry } from "./generationStream";

function storyboardCall(id = "call_1"): ToolCall {
  return {
    id,
    name: "write_storyboard_rows",
    arguments: {
      scriptEpisodeId: "ep_2",
      rows: [
        { sceneNo: "1", order: 0, visualPrompt: "wide shot" },
        { sceneNo: "1", order: 1, visualPrompt: "close shot" },
      ],
    },
  };
}

describe("agent storyboard stream bridge", () => {
  it("streams storyboard rows from the tool call and settles on success", () => {
    const reg = createGenerationStreamRegistry();
    const events: GenerationStreamEvent[] = [];
    reg.subscribe("p1", (e) => events.push(e));
    const bridge = createAgentStoryboardStreamBridge({ projectId: "p1" }, reg);

    bridge.feedToolCall(storyboardCall());
    bridge.settleToolResult("call_1", { ok: true });

    expect(reg.get("p1", "storyboard:ep_2")).toMatchObject({
      status: "done",
      items: [
        { sceneNo: "1", order: 0, visualPrompt: "wide shot" },
        { sceneNo: "1", order: 1, visualPrompt: "close shot" },
      ],
    });
    expect(events.map((e) => e.type)).toEqual(["started", "item", "item", "done"]);
  });

  it("marks the storyboard stream failed when the write tool reports an error", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentStoryboardStreamBridge({ projectId: "p1" }, reg);

    bridge.feedToolCall(storyboardCall());
    bridge.settleToolResult("call_1", { error: "invalid rows" });

    expect(reg.get("p1", "storyboard:ep_2")).toMatchObject({
      status: "error",
      error: "invalid rows",
    });
  });

  it("ignores unrelated tool calls", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentStoryboardStreamBridge({ projectId: "p1" }, reg);

    bridge.feedToolCall({ id: "call_x", name: "read_project_state", arguments: {} });

    expect(reg.snapshot("p1")).toEqual([]);
  });
});
