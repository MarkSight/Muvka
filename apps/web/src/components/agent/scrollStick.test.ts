import { describe, expect, it } from "vitest";
import { isUserInitiatedScrollPause, shouldStickToBottom } from "./scrollStick.js";

describe("shouldStickToBottom", () => {
  it("jumps to bottom on first render even when scrolled to the top", () => {
    // The exact return-to-conversation case: tall transcript, scrollTop 0.
    expect(
      shouldStickToBottom({
        firstRender: true,
        scrollHeight: 5000,
        scrollTop: 0,
        clientHeight: 600,
      }),
    ).toBe(true);
  });

  it("sticks while the user is following along near the bottom", () => {
    expect(
      shouldStickToBottom({
        firstRender: false,
        scrollHeight: 5000,
        scrollTop: 4380,
        clientHeight: 600,
      }),
    ).toBe(true); // distance = 20 <= 80
  });

  it("does NOT hijack scroll when the user has scrolled up to read", () => {
    expect(
      shouldStickToBottom({
        firstRender: false,
        scrollHeight: 5000,
        scrollTop: 1000,
        clientHeight: 600,
      }),
    ).toBe(false); // distance = 3400
  });

  it("respects a custom threshold", () => {
    const base = { firstRender: false, scrollHeight: 5000, scrollTop: 4300, clientHeight: 600 };
    expect(shouldStickToBottom({ ...base })).toBe(false); // distance 100 > 80
    expect(shouldStickToBottom({ ...base, threshold: 120 })).toBe(true);
  });

  it("pauses only when a real user scroll moves beyond the threshold", () => {
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 81,
        sourceIsProgrammatic: false,
      }),
    ).toBe(true);
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 80,
        sourceIsProgrammatic: false,
      }),
    ).toBe(false);
  });

  it("does not pause for a programmatic scroll event", () => {
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 5000,
        sourceIsProgrammatic: true,
      }),
    ).toBe(false);
  });

  it("uses a custom pause threshold", () => {
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 121,
        threshold: 120,
        sourceIsProgrammatic: false,
      }),
    ).toBe(true);
    expect(
      isUserInitiatedScrollPause({
        distanceFromBottom: 120,
        threshold: 120,
        sourceIsProgrammatic: false,
      }),
    ).toBe(false);
  });
});
