import { describe, expect, it } from "vitest";
import { createAgentDocStreamBridge, extractLiveBlocks, streamKeyForBlock } from "./agentDocStream";
import { type GenerationStreamEvent, createGenerationStreamRegistry } from "./generationStream";

describe("agent doc open-tag detector", () => {
  it("reads an unclosed block's content up to end of text", () => {
    const blocks = extractLiveBlocks("intro <storySkeleton>line one\nline two", "storySkeleton");
    expect(blocks).toEqual([{ attrs: {}, content: "line one\nline two", closed: false }]);
  });

  it("reads a closed block and its attributes", () => {
    const blocks = extractLiveBlocks(
      '<scriptItem name="EP3 标题">body</scriptItem> tail',
      "scriptItem",
    );
    expect(blocks).toEqual([{ attrs: { name: "EP3 标题" }, content: "body", closed: true }]);
  });

  it("handles multiple occurrences of the same tag", () => {
    const blocks = extractLiveBlocks("<scriptItem>a</scriptItem><scriptItem>b", "scriptItem");
    expect(blocks).toEqual([
      { attrs: {}, content: "a", closed: true },
      { attrs: {}, content: "b", closed: false },
    ]);
  });
});

describe("stream key for block", () => {
  const ctx = { projectId: "p1" };
  it("maps skeleton and strategy to project-scoped keys", () => {
    expect(streamKeyForBlock("storySkeleton", {}, ctx)).toBe("skeleton:p1");
    expect(streamKeyForBlock("adaptationStrategy", {}, ctx)).toBe("strategy:p1");
  });
  it("keys an episode script by explicit id, then inferred number, then surface", () => {
    expect(streamKeyForBlock("scriptItem", { scriptEpisodeId: "ep_9" }, ctx)).toBe(
      "episode_script:ep_9",
    );
    expect(streamKeyForBlock("scriptItem", { name: "EP4 标题" }, ctx)).toBe("episode_script:ep#4");
    expect(
      streamKeyForBlock("scriptItem", {}, { projectId: "p1", surfaceScriptEpisodeId: "ep_2" }),
    ).toBe("episode_script:ep_2");
  });
});

describe("agent doc stream bridge", () => {
  it("streams growing inner content as deltas and settles on finishAll", () => {
    const reg = createGenerationStreamRegistry();
    const events: GenerationStreamEvent[] = [];
    reg.subscribe("p1", (e) => events.push(e));
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.feed("prefix <storySkeleton>Act 1");
    bridge.feed("prefix <storySkeleton>Act 1\nAct 2</storySkeleton>");
    bridge.finishAll();

    expect(reg.get("p1", "skeleton:p1")).toMatchObject({
      text: "Act 1\nAct 2",
      status: "done",
    });
    expect(events.map((e) => e.type)).toEqual(["delta", "delta", "done"]);
  });

  it("only appends the newly arrived characters across feeds", () => {
    const reg = createGenerationStreamRegistry();
    const deltas: string[] = [];
    reg.subscribe("p1", (e) => {
      if (e.type === "delta") deltas.push(e.delta);
    });
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);
    bridge.feed("<adaptationStrategy>AB");
    bridge.feed("<adaptationStrategy>ABCD");
    expect(deltas).toEqual(["AB", "CD"]);
  });
});
