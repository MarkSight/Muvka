import { describe, expect, it } from "vitest";
import { GenerationStreamStore, isStreaming } from "./generationStream";

describe("客户端生成流开始状态", () => {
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
