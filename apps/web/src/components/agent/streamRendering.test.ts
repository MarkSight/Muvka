import { describe, expect, it } from "vitest";
import {
  CHAT_STREAM_THROTTLE_MS,
  shouldRenderMarkdownForTextPart,
  shouldShowThinkingStatus,
} from "./streamRendering";

describe("agent stream rendering", () => {
  it("throttles streamed chat updates enough to keep page controls responsive", () => {
    // 常量现值 120 ms 是实现取值，断言只锁 ≥100 ms 的下限，留出调参余地。
    expect(CHAT_STREAM_THROTTLE_MS).toBeGreaterThanOrEqual(100);
  });

  it("always renders markdown for the live assistant text part to prevent layout jumps", () => {
    expect(shouldRenderMarkdownForTextPart()).toBe(true);
  });

  it("hides the thinking indicator once the assistant has started responding", () => {
    // 还在思考：流开着，但还没有助手消息
    expect(shouldShowThinkingStatus({ streaming: true, lastRole: "user" })).toBe(true);
    expect(shouldShowThinkingStatus({ streaming: true, lastRole: undefined })).toBe(true);
    // 已经开始回答：撤掉转圈，免得压在正文上
    expect(shouldShowThinkingStatus({ streaming: true, lastRole: "assistant" })).toBe(false);
    // 根本没在流式
    expect(shouldShowThinkingStatus({ streaming: false, lastRole: "user" })).toBe(false);
    expect(shouldShowThinkingStatus({ streaming: false, lastRole: "assistant" })).toBe(false);
  });
});
