import {
  type ProjectStateAccess,
  type ToolCall,
  type ToolContext,
  buildAgentToolRegistry,
} from "@markartland/agent";
import { describe, expect, it } from "vitest";
import { normalizeAgentStoryboardRows } from "./agent";
import { createAgentStoryboardStreamBridge } from "./agentStoryboardStream";
import { type GenerationStreamEvent, createGenerationStreamRegistry } from "./generationStream";

const fullStoryboardRow = {
  sceneNo: 2,
  order: 1,
  durationSec: 4,
  visualPrompt: "A guarded medium shot",
  videoDescription: "The guard turns toward the gate",
  sceneAssetId: "asset_scene",
  characterBindings: [
    {
      characterAssetId: "asset_guard",
      effectiveAssetId: "derived_guard_uniform",
      effectiveAssetKind: "derived_asset" as const,
      stateNote: "ceremonial uniform",
    },
  ],
  propAssetIds: ["asset_lantern"],
  blocking: {
    version: 1 as const,
    stage: { widthM: 12, depthM: 8 },
    actors: [
      {
        id: "guard",
        assetId: "derived_guard_uniform",
        label: "Guard",
        x: 2,
        y: 3,
        facingDeg: 90,
      },
    ],
    camera: {
      x: 6,
      y: 7,
      heightM: 1.7,
      facingDeg: 180,
      shotSize: "medium" as const,
      endPose: null,
    },
  },
  continuityState: {
    version: 1 as const,
    predecessorStoryboardId: "shot_1",
    timeOfDay: "night",
    weather: "clear",
    characters: [
      {
        characterAssetId: "asset_guard",
        costume: { assetId: "derived_guard_uniform", description: "ceremonial uniform" },
        injury: "none",
        heldPropAssetIds: ["asset_lantern"],
      },
    ],
    allowedChanges: [],
  },
};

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

describe("write_storyboard_rows host contract", () => {
  it("keeps the complete typed row and episode scope across the tool boundary", async () => {
    const writes: Array<{ kind: string; data: Record<string, unknown>; action?: string }> = [];
    const state: ProjectStateAccess = {
      read: async () => null,
      write: async (kind, data, action) => {
        writes.push({ kind, data, action });
        return { ok: true };
      },
      searchMemory: async () => [],
      createTask: async () => null,
      cancelTask: async () => null,
      cancelAllTasks: async () => null,
    };
    const context: ToolContext = {
      projectId: "project_1",
      sessionId: "session_1",
      state,
      enqueueInjection: () => {},
      runSubagent: async () => "",
    };

    await buildAgentToolRegistry().execute(
      "write_storyboard_rows",
      { scriptEpisodeId: "episode_2", rows: [fullStoryboardRow] },
      context,
    );

    expect(writes).toEqual([
      {
        kind: "storyboards",
        action: "replace",
        data: {
          scriptEpisodeId: "episode_2",
          storyboardSchemaVersion: 1,
          rows: [expect.objectContaining(fullStoryboardRow)],
        },
      },
    ]);
  });

  it("returns an exact row and field path before any host write", async () => {
    const invalid = {
      ...fullStoryboardRow,
      characterBindings: [
        {
          characterAssetId: "asset_guard",
          effectiveAssetKind: "derived_asset",
          stateNote: "",
        },
      ],
    };
    const result = await buildAgentToolRegistry().execute(
      "write_storyboard_rows",
      { scriptEpisodeId: "episode_2", rows: [invalid] },
      {
        projectId: "project_1",
        sessionId: "session_1",
        state: {
          read: async () => null,
          write: async () => {
            throw new Error("must not write");
          },
          searchMemory: async () => [],
          createTask: async () => null,
          cancelTask: async () => null,
          cancelAllTasks: async () => null,
        },
        enqueueInjection: () => {},
        runSubagent: async () => "",
      },
    );

    expect(result).toMatchObject({
      error: {
        code: "invalid_tool_arguments",
        issues: [
          expect.objectContaining({
            path: "rows.0.characterBindings.0.effectiveAssetKind",
          }),
        ],
      },
    });
  });

  it("projects typed rows once while leaving legacy state writes unchanged", () => {
    const typed = normalizeAgentStoryboardRows([fullStoryboardRow], 1);
    expect(typed).toMatchObject({
      ok: true,
      rows: [
        {
          sceneAssetId: "asset_scene",
          characterBindings: fullStoryboardRow.characterBindings,
          propAssetIds: ["asset_lantern"],
          videoDesc: {
            visual: "The guard turns toward the gate",
            continuityState: fullStoryboardRow.continuityState,
          },
        },
      ],
    });

    const legacy = { sceneNo: "2", order: 1, visualPrompt: "legacy" };
    expect(normalizeAgentStoryboardRows([legacy], undefined)).toEqual({
      ok: true,
      rows: [legacy],
    });
  });
});
