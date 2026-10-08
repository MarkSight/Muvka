/**
 * 生成流注册表的契约测试：事件顺序 `started → delta/item → done`，快照可回放已缓冲的文本与条目，
 * 流落定或退订后的写入被丢弃。
 *
 * 回归守卫：2026-06-22 之前流要等首个 token 或完整写入工具参数才建立，等待首段期间页面没有任何
 * 生成信号（见 docs/fixlog/20260622-agent-document-start-state.md）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GenerationStreamEvent, createGenerationStreamRegistry } from "./generationStream";

describe("generation stream registry", () => {
  it("预览与推理在提交前可见，快照可恢复；提交/失败不会把预览当作保存正文", () => {
    const registry = createGenerationStreamRegistry();
    registry.begin("p", "skeleton:p");
    registry.appendText("p", "skeleton:p", "已保存");
    registry.setLiveStage("p", "skeleton:p", {
      kind: "source",
      position: 2,
      total: 5,
      state: "thinking",
    });
    registry.appendReasoning("p", "skeleton:p", "核对因果");
    registry.appendPreview("p", "skeleton:p", "逐字正文");
    expect(registry.snapshot("p")[0]).toMatchObject({
      text: "已保存",
      live: { preview: "逐字正文", reasoning: "核对因果" },
    });
    registry.replaceText("p", "skeleton:p", "已保存\n\n逐字正文");
    expect(registry.get("p", "skeleton:p")).toMatchObject({
      text: "已保存\n\n逐字正文",
      live: { preview: "" },
    });
    registry.appendPreview("p", "skeleton:p", "未保存草稿");
    registry.fail("p", "skeleton:p", "timeout");
    registry.appendReasoning("p", "skeleton:p", "晚到");
    expect(registry.get("p", "skeleton:p")).toMatchObject({
      text: "已保存\n\n逐字正文",
      live: { preview: "", reasoning: "核对因果" },
      status: "error",
    });
  });
  it("regression: 空正文生成开始必须通知已连接订阅者（2026-06-22）", () => {
    const registry = createGenerationStreamRegistry();
    const events: GenerationStreamEvent[] = [];
    registry.subscribe("p1", (event) => events.push(event));

    registry.begin("p1", "skeleton:p1");

    expect(events).toEqual([{ type: "started", key: "skeleton:p1" }]);
    expect(registry.get("p1", "skeleton:p1")).toMatchObject({
      text: "",
      status: "generating",
    });
  });
  it("buffers text and items, and replays them via snapshot", () => {
    const reg = createGenerationStreamRegistry();
    reg.begin("p1", "chapter:c1");
    reg.appendText("p1", "chapter:c1", "Hello ");
    reg.appendText("p1", "chapter:c1", "world");
    reg.pushItem("p1", "outline:n1", "ignored — no stream begun");

    const snap = reg.get("p1", "chapter:c1");
    expect(snap).toMatchObject({ text: "Hello world", status: "generating", items: [] });
    // 没有 begin 就 pushItem 是无操作，不会建流。
    expect(reg.get("p1", "outline:n1")).toBeNull();
  });

  it("delivers delta/item/done events to subscribers", () => {
    const reg = createGenerationStreamRegistry();
    const events: GenerationStreamEvent[] = [];
    const unsub = reg.subscribe("p1", (e) => events.push(e));

    reg.begin("p1", "outline:n1");
    reg.appendText("p1", "outline:n1", "[");
    reg.pushItem("p1", "outline:n1", { title: "Ch1" });
    reg.finish("p1", "outline:n1");
    unsub();
    reg.appendText("p1", "outline:n1", "after unsub"); // 被忽略：流已结束且已退订

    expect(events).toEqual([
      { type: "started", key: "outline:n1" },
      { type: "delta", key: "outline:n1", delta: "[" },
      { type: "item", key: "outline:n1", item: { title: "Ch1" } },
      { type: "done", key: "outline:n1" },
    ]);
  });

  it("ignores writes after a stream settles", () => {
    const reg = createGenerationStreamRegistry();
    reg.begin("p1", "bible:n1");
    reg.appendText("p1", "bible:n1", "{");
    reg.finish("p1", "bible:n1");
    reg.appendText("p1", "bible:n1", "more"); // dropped
    reg.pushItem("p1", "bible:n1", {}); // dropped
    expect(reg.get("p1", "bible:n1")).toMatchObject({ text: "{", status: "done", items: [] });
  });

  it("records a failure reason", () => {
    const reg = createGenerationStreamRegistry();
    reg.begin("p1", "events:c1");
    reg.fail("p1", "events:c1", "boom");
    expect(reg.get("p1", "events:c1")).toMatchObject({ status: "error", error: "boom" });
  });

  it("begin restarts a stream, discarding the prior buffer", () => {
    const reg = createGenerationStreamRegistry();
    reg.begin("p1", "chapter:c1");
    reg.appendText("p1", "chapter:c1", "first attempt");
    reg.begin("p1", "chapter:c1");
    reg.appendText("p1", "chapter:c1", "retry");
    expect(reg.get("p1", "chapter:c1")?.text).toBe("retry");
  });

  it("scopes streams and subscribers per project", () => {
    const reg = createGenerationStreamRegistry();
    const p1: GenerationStreamEvent[] = [];
    reg.subscribe("p1", (e) => p1.push(e));
    reg.begin("p2", "chapter:c1");
    reg.appendText("p2", "chapter:c1", "x");
    expect(p1).toEqual([]);
    expect(reg.snapshot("p1")).toEqual([]);
    expect(reg.snapshot("p2")).toHaveLength(1);
  });

  describe("eviction", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("retains a settled stream for late joiners, then evicts it", () => {
      const reg = createGenerationStreamRegistry({ retainMs: 1000 });
      reg.begin("p1", "chapter:c1");
      reg.finish("p1", "chapter:c1");
      expect(reg.get("p1", "chapter:c1")).not.toBeNull();
      vi.advanceTimersByTime(1000);
      expect(reg.get("p1", "chapter:c1")).toBeNull();
    });

    it("evicts immediately when retainMs is 0", () => {
      const reg = createGenerationStreamRegistry({ retainMs: 0 });
      reg.begin("p1", "chapter:c1");
      reg.finish("p1", "chapter:c1");
      expect(reg.get("p1", "chapter:c1")).toBeNull();
    });
  });
});
