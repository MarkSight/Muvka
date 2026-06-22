import { describe, expect, it } from "vitest";
import {
  createAgentDocStreamBridge,
  extractLiveBlocks,
  streamKeyForBlock,
  streamWriteForToolCall,
} from "./agentDocStream";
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
  it("regression: 故事骨架首个正文到达前界面没有生成状态（2026-06-22）", () => {
    const reg = createGenerationStreamRegistry();
    const events: GenerationStreamEvent[] = [];
    reg.subscribe("p1", (event) => events.push(event));
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.startSkill("story-skeleton");

    expect(reg.get("p1", "skeleton:p1")).toMatchObject({
      text: "",
      status: "generating",
    });
    expect(events).toEqual([{ type: "started", key: "skeleton:p1" }]);
  });

  it("does not reset text when the document signal repeats after deltas arrive", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.startSkill("story-skeleton");
    bridge.feed("<storySkeleton>第一幕");
    bridge.startSkill("story-skeleton");

    expect(reg.get("p1", "skeleton:p1")).toMatchObject({
      text: "第一幕",
      status: "generating",
    });
  });

  it("does not start a document stream for an unrelated skill", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.startSkill("generate-assets");

    expect(reg.snapshot("p1")).toEqual([]);
  });

  it("settles a started stream when the turn fails before the first document token", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.startSkill("story-skeleton");
    bridge.failAll("provider_error");

    expect(reg.get("p1", "skeleton:p1")).toMatchObject({
      text: "",
      status: "error",
      error: "provider_error",
    });
  });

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
    expect(events.map((e) => e.type)).toEqual(["started", "delta", "delta", "done"]);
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

  it("regression: 拍摄计划实时预览不得显示重复捕获标签（2026-06-22）", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentDocStreamBridge(
      { projectId: "p1", surfaceScriptEpisodeId: "sep_6d6b6cebaab74726ad08" },
      reg,
    );

    bridge.feed('<scriptPlan><scriptPlan scriptEpisodeId="sep_6d6b6cebaab74726ad08"');
    expect(reg.get("p1", "shooting_plan:sep_6d6b6cebaab74726ad08")?.text).toBe("");

    bridge.feed(
      '<scriptPlan><scriptPlan scriptEpisodeId="sep_6d6b6cebaab74726ad08"># EP01：重生与糊糊 — 导演拍摄计划',
    );

    expect(reg.get("p1", "shooting_plan:sep_6d6b6cebaab74726ad08")?.text).toBe(
      "# EP01：重生与糊糊 — 导演拍摄计划",
    );
  });

  it("streams documents from write_project_state tool calls before XML restatement", () => {
    const reg = createGenerationStreamRegistry();
    const events: GenerationStreamEvent[] = [];
    reg.subscribe("p1", (e) => events.push(e));
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.feedToolCall({
      id: "call_1",
      name: "write_project_state",
      arguments: {
        kind: "script_workspace",
        data: { kind: "skeleton", content: "骨架正文" },
      },
    });
    bridge.settleToolResult("call_1", { ok: true });

    expect(reg.get("p1", "skeleton:p1")).toMatchObject({
      text: "骨架正文",
      status: "done",
    });
    expect(events.map((e) => e.type)).toEqual(["started", "delta", "done"]);
  });

  it("marks a tool-backed doc stream failed when the write result is an error", () => {
    const reg = createGenerationStreamRegistry();
    const bridge = createAgentDocStreamBridge({ projectId: "p1" }, reg);

    bridge.feedToolCall({
      id: "call_1",
      name: "write_project_state",
      arguments: {
        kind: "episode_production_workspace",
        data: { kind: "shooting_plan", scriptEpisodeId: "ep_2", content: "计划正文" },
      },
    });
    bridge.settleToolResult("call_1", { error: "write failed" });

    expect(reg.get("p1", "shooting_plan:ep_2")).toMatchObject({
      status: "error",
      error: "write failed",
    });
  });
});

describe("streamWriteForToolCall", () => {
  it("maps script episode writes by explicit episode id or episode number", () => {
    expect(
      streamWriteForToolCall(
        {
          id: "call_1",
          name: "write_project_state",
          arguments: {
            kind: "script_episode",
            data: { scriptEpisodeId: "ep_9", content: "剧本正文" },
          },
        },
        { projectId: "p1" },
      ),
    ).toEqual({ key: "episode_script:ep_9", content: "剧本正文" });

    expect(
      streamWriteForToolCall(
        {
          id: "call_2",
          name: "write_project_state",
          arguments: { kind: "script_episode", data: { episode: 3, content: "EP3" } },
        },
        { projectId: "p1" },
      ),
    ).toEqual({ key: "episode_script:ep#3", content: "EP3" });
  });

  it("uses the selected surface episode before an inferred episode number", () => {
    expect(
      streamWriteForToolCall(
        {
          id: "call_1",
          name: "write_project_state",
          arguments: { kind: "script_episode", data: { episode: 2, content: "EP2" } },
        },
        { projectId: "p1", surfaceScriptEpisodeId: "sep_2" },
      ),
    ).toEqual({ key: "episode_script:sep_2", content: "EP2" });
  });
});
