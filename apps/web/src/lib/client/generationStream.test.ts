import { describe, expect, it, vi } from "vitest";
import { GenerationStreamStore, isStreaming } from "./generationStream";

describe("客户端生成流开始状态", () => {
  it("增量预览/推理、原子提交和重连快照不会混入保存正文", () => {
    const store = new GenerationStreamStore();
    store.applyEvent({ type: "started", key: "skeleton:p" });
    store.applyEvent({
      type: "live_stage",
      key: "skeleton:p",
      stage: {
        kind: "plan_assignment",
        taskId: "current",
        saved: 20,
        attempt: 4,
        retryReason: "context_limit",
        position: 21,
        total: 26,
        state: "splitting",
      },
    });
    store.applyEvent({ type: "reasoning_delta", key: "skeleton:p", delta: "真实推理" });
    store.applyEvent({ type: "preview_delta", key: "skeleton:p", delta: "实时正文" });
    expect(store.get("skeleton:p")).toMatchObject({
      text: "",
      live: {
        preview: "实时正文",
        reasoning: "真实推理",
        stage: {
          taskId: "current",
          saved: 20,
          attempt: 4,
          retryReason: "context_limit",
          state: "splitting",
        },
      },
    });
    const snapshot = store.get("skeleton:p");
    const reconnected = new GenerationStreamStore();
    reconnected.applySnapshot([{ key: "skeleton:p", ...snapshot! }]);
    expect(reconnected.get("skeleton:p")).toEqual(snapshot);
    store.applyEvent({ type: "text_replace", key: "skeleton:p", text: "实时正文" });
    expect(store.get("skeleton:p")).toMatchObject({ text: "实时正文", live: { preview: "" } });
    store.applyEvent({ type: "preview_delta", key: "skeleton:p", delta: "未保存" });
    store.applyEvent({ type: "error", key: "skeleton:p", error: "timeout" });
    expect(store.get("skeleton:p")).toMatchObject({ text: "实时正文", live: { preview: "" } });
  });
  it("regression: started 必须在空正文时建立 generating slice（2026-06-22）", () => {
    const store = new GenerationStreamStore();

    store.applyEvent({ type: "started", key: "skeleton:p1" });

    expect(store.get("skeleton:p1")).toEqual({
      text: "",
      items: [],
      status: "generating",
    });
    expect(isStreaming(store.get("skeleton:p1"))).toBe(true);
  });
});

describe("客户端生成流高频更新节流", () => {
  it("regression: 连续推理与预览 delta 只触发一次渲染通知（2026-10-10）", async () => {
    vi.useFakeTimers();
    try {
      const store = new GenerationStreamStore();
      let notifications = 0;
      store.subscribe("skeleton:prj_1", () => {
        notifications += 1;
      });
      store.applyEvent({ type: "started", key: "skeleton:prj_1" });
      store.applyEvent({
        type: "live_stage",
        key: "skeleton:prj_1",
        stage: { kind: "source", position: 1, total: 3, state: "thinking" },
      });
      for (let index = 0; index < 200; index += 1) {
        store.applyEvent({ type: "reasoning_delta", key: "skeleton:prj_1", delta: "a" });
        store.applyEvent({ type: "preview_delta", key: "skeleton:prj_1", delta: "b" });
      }
      expect(store.get("skeleton:prj_1")).toMatchObject({
        live: { reasoning: "a".repeat(200), preview: "b".repeat(200) },
      });
      expect(notifications).toBe(0);
      vi.advanceTimersByTime(100);
      expect(notifications).toBe(1);
      store.applyEvent({ type: "reasoning_delta", key: "skeleton:prj_1", delta: "c" });
      expect(notifications).toBe(1);
      store.flushNotifications();
      expect(notifications).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
