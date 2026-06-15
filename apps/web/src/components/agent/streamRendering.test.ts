import { describe, expect, it } from "vitest";
import { CHAT_STREAM_THROTTLE_MS, shouldRenderMarkdownForTextPart } from "./streamRendering";

describe("agent stream rendering", () => {
  it("throttles streamed chat updates enough to keep page controls responsive", () => {
    expect(CHAT_STREAM_THROTTLE_MS).toBeGreaterThanOrEqual(100);
  });

  it("uses low-cost text rendering for the live assistant text part", () => {
    expect(shouldRenderMarkdownForTextPart({ live: true, lastGroup: true })).toBe(false);
    expect(shouldRenderMarkdownForTextPart({ live: false, lastGroup: true })).toBe(true);
    expect(shouldRenderMarkdownForTextPart({ live: true, lastGroup: false })).toBe(true);
  });
});
