export interface CanvasPointerSample {
  pointerId: number;
  clientX: number;
  clientY: number;
}

interface CanvasPointerCaptureTarget extends EventTarget {
  setPointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
  releasePointerCapture?: (pointerId: number) => void;
}

export type DisposeCanvasPointerSession = (notifyCancel?: boolean) => void;

export function beginCanvasPointerSession({
  target,
  pointerId,
  onMove,
  onFinish,
  onCancel,
}: {
  target: CanvasPointerCaptureTarget;
  pointerId: number;
  onMove: (event: CanvasPointerSample) => void;
  onFinish: (event: CanvasPointerSample) => void;
  onCancel: () => void;
}): DisposeCanvasPointerSession {
  let active = true;

  const matches = (event: Event): event is Event & CanvasPointerSample =>
    "pointerId" in event && event.pointerId === pointerId;

  const removeListeners = () => {
    target.removeEventListener("pointermove", handleMove);
    target.removeEventListener("pointerup", handleUp);
    target.removeEventListener("pointercancel", handleCancel);
    target.removeEventListener("lostpointercapture", handleLostCapture);
  };

  const stop = (notifyCancel: boolean) => {
    if (!active) return;
    active = false;
    removeListeners();
    try {
      if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture?.(pointerId);
    } catch {
      // The browser may already have released capture after pointerup/cancel.
    }
    if (notifyCancel) onCancel();
  };

  function handleMove(event: Event) {
    if (active && matches(event)) onMove(event);
  }

  function handleUp(event: Event) {
    if (!active || !matches(event)) return;
    stop(false);
    onFinish(event);
  }

  function handleCancel(event: Event) {
    if (active && matches(event)) stop(true);
  }

  function handleLostCapture(event: Event) {
    if (active && matches(event)) stop(true);
  }

  target.addEventListener("pointermove", handleMove);
  target.addEventListener("pointerup", handleUp);
  target.addEventListener("pointercancel", handleCancel);
  target.addEventListener("lostpointercapture", handleLostCapture);
  try {
    target.setPointerCapture?.(pointerId);
  } catch {
    // Listener cleanup still works when a synthetic/test target cannot capture.
  }

  return (notifyCancel = false) => stop(notifyCancel);
}
