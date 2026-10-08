import { describe, expect, it } from "vitest";
import { GenerationStreamStore, isStreaming } from "./generationStream";

describe("客户端生成流开始状态", () => {
  it("增量预览/推理、原子提交和重连快照不会混入保存正文", () => {
    const store = new GenerationStreamStore();
    store.applyEvent({ type: "started", key: "skeleton:p" });
    store.applyEvent({
      type: "live_stage",
      key: "skeleton:p",
      stage: { kind: "source", position: 1, total: 3, state: "thinking" },
    });
    store.applyEvent({ type: "reasoning_delta", key: "skeleton:p", delta: "真实推理" });
    store.applyEvent({ type: "preview_delta", key: "skeleton:p", delta: "实时正文" });
    expect(store.get("skeleton:p")).toMatchObject({
      text: "",
      live: { preview: "实时正文", reasoning: "真实推理" },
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
