import { describe, expect, it, vi } from "vitest";
import { beginCanvasPointerSession } from "./canvasPointerSession";

class PointerTarget extends EventTarget {
  captured: number | null = null;

  setPointerCapture(pointerId: number) {
    this.captured = pointerId;
  }

  hasPointerCapture(pointerId: number) {
    return this.captured === pointerId;
  }

  releasePointerCapture(pointerId: number) {
    if (this.captured === pointerId) this.captured = null;
  }
}

function pointerEvent(type: string, pointerId: number, clientX = 0, clientY = 0) {
  return Object.assign(new Event(type), { pointerId, clientX, clientY });
}

describe("canvas pointer session", () => {
  it("regression: pointerup immediately ends image dragging（2026-06-21）", () => {
    const target = new PointerTarget();
    const onMove = vi.fn();
    const onFinish = vi.fn();
    const onCancel = vi.fn();

    beginCanvasPointerSession({ target, pointerId: 7, onMove, onFinish, onCancel });
    target.dispatchEvent(pointerEvent("pointermove", 8, 100, 100));
    target.dispatchEvent(pointerEvent("pointermove", 7, 20, 30));
    target.dispatchEvent(pointerEvent("pointerup", 7, 24, 36));
    target.dispatchEvent(pointerEvent("pointermove", 7, 40, 50));
    target.dispatchEvent(pointerEvent("pointerup", 7, 40, 50));

    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({ clientX: 20, clientY: 30 }));
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({ clientX: 24, clientY: 36 }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(target.captured).toBeNull();
  });

  it.each(["pointercancel", "lostpointercapture"])(
    "cleans the active session on %s",
    (eventType) => {
      const target = new PointerTarget();
      const onMove = vi.fn();
      const onFinish = vi.fn();
      const onCancel = vi.fn();

      beginCanvasPointerSession({ target, pointerId: 3, onMove, onFinish, onCancel });
      target.dispatchEvent(pointerEvent(eventType, 3));
      target.dispatchEvent(pointerEvent("pointermove", 3, 10, 10));

      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onMove).not.toHaveBeenCalled();
      expect(onFinish).not.toHaveBeenCalled();
      expect(target.captured).toBeNull();
    },
  );

  it("allows a replacement or unmount to dispose listeners deterministically", () => {
    const target = new PointerTarget();
    const onMove = vi.fn();
    const onFinish = vi.fn();
    const onCancel = vi.fn();
    const dispose = beginCanvasPointerSession({
      target,
      pointerId: 5,
      onMove,
      onFinish,
      onCancel,
    });

    dispose(true);
    target.dispatchEvent(pointerEvent("pointermove", 5, 10, 10));
    target.dispatchEvent(pointerEvent("pointerup", 5, 10, 10));

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onMove).not.toHaveBeenCalled();
    expect(onFinish).not.toHaveBeenCalled();
  });
});
