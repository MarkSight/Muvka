// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIDDEN_STREAM_GRACE_MS, keepStreamWhileVisible } from "./projectStreamVisibility";

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("keepStreamWhileVisible (D-084)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setVisibility("visible");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup() {
    const closes: ReturnType<typeof vi.fn>[] = [];
    const open = vi.fn(() => {
      const close = vi.fn();
      closes.push(close);
      return { close };
    });
    const onReconnect = vi.fn();
    const dispose = keepStreamWhileVisible({ open, onReconnect });
    return { open, closes, onReconnect, dispose };
  }

  it("opens immediately while the page is visible", () => {
    const { open, onReconnect } = setup();
    expect(open).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it("closes after staying hidden for 30s, then reconnects and reports once when visible", () => {
    const { open, closes, onReconnect } = setup();
    setVisibility("hidden");
    vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS - 1);
    expect(closes[0]).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
    setVisibility("visible");
    expect(open).toHaveBeenCalledTimes(2);
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("a short hide does not close and does not reconnect", () => {
    const { open, closes, onReconnect } = setup();
    setVisibility("hidden");
    vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS - 1000);
    setVisibility("visible");
    vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS * 2);
    expect(closes[0]).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it("dispose closes the live stream and cancels the pending timer and listener", () => {
    const { open, closes, dispose } = setup();
    setVisibility("hidden");
    dispose();
    expect(closes[0]).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS);
    setVisibility("visible");
    expect(open).toHaveBeenCalledTimes(1);
    expect(closes[0]).toHaveBeenCalledTimes(1);
  });

  it("dispose after the stream was closed by hiding does not close twice or reopen", () => {
    const { open, closes, dispose } = setup();
    setVisibility("hidden");
    vi.advanceTimersByTime(HIDDEN_STREAM_GRACE_MS);
    dispose();
    setVisibility("visible");
    expect(closes[0]).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
