import { describe, expect, it } from "vitest";
import {
  CHAT_STREAM_THROTTLE_MS,
  shouldRenderMarkdownForTextPart,
  shouldShowThinkingStatus,
} from "./streamRendering";

describe("agent stream rendering", () => {
  it("throttles streamed chat updates enough to keep page controls responsive", () => {
    expect(CHAT_STREAM_THROTTLE_MS).toBeGreaterThanOrEqual(100);
  });

  it("always renders markdown for the live assistant text part to prevent layout jumps", () => {
    expect(shouldRenderMarkdownForTextPart()).toBe(true);
  });

  it("hides the thinking indicator once the assistant has started responding", () => {
    // Still thinking: stream is open but no assistant message yet
    expect(shouldShowThinkingStatus({ streaming: true, lastRole: "user" })).toBe(true);
    expect(shouldShowThinkingStatus({ streaming: true, lastRole: undefined })).toBe(true);
    // Already responding: suppress the spinner so it doesn't overlap text
    expect(shouldShowThinkingStatus({ streaming: true, lastRole: "assistant" })).toBe(false);
    // Not streaming at all
    expect(shouldShowThinkingStatus({ streaming: false, lastRole: "user" })).toBe(false);
    expect(shouldShowThinkingStatus({ streaming: false, lastRole: "assistant" })).toBe(false);
  });
});
