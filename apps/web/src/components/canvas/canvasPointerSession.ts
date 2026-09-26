/**
 * 画布指针会话：为一次拖拽挂好 pointer 监听并接管指针捕获，结束时统一解绑。
 *
 * 生命周期：按下时 `beginCanvasPointerSession` → 期间 `onMove` → `pointerup` 回调 `onFinish`；
 *   `pointercancel`、`lostpointercapture` 或调用方主动 dispose(true) 回调 `onCancel`。
 *   两者互斥且只会发生一次（`active` 守卫）。
 * 不变量：
 *   1. dispose 之后所有监听都已摘除，重复调用无副作用；
 *   2. 只受理 pointerId 相同的事件，多指或鼠标混用时不会串台；
 *   3. 开始新会话前调用方要先 dispose 旧的（`InfiniteCanvas.tsx` 与检查器面板都这么做）。
 * 影响面：节点拖拽、框选、画布平移与检查器面板的移动/改宽都走这一个会话实现，
 *   改事件契约会同时影响这几处。
 * 兜底：目标不支持指针捕获（测试用的合成 EventTarget）时，捕获与释放的异常被吞掉，监听清理照常生效。
 */

/** 一次指针采样，坐标是屏幕坐标（px），调用方按当前缩放自己换算世界坐标。 */
export interface CanvasPointerSample {
  pointerId: number;
  clientX: number;
  clientY: number;
}

/** 只要求捕获相关的几个可选方法的 EventTarget；真实 DOM 元素与测试替身都满足。 */
interface CanvasPointerCaptureTarget extends EventTarget {
  setPointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
  releasePointerCapture?: (pointerId: number) => void;
}

/**
 * 会话的销毁函数；参数为 true 时会补一次 `onCancel`（取消语义），默认静默清理。
 */
export type DisposeCanvasPointerSession = (notifyCancel?: boolean) => void;

/**
 * 开始一次指针会话并返回 dispose 函数。
 *
 * `onFinish` 在 pointerup 时收到最后的采样；`onCancel` 在 pointercancel/lostpointercapture
 * 或 dispose(true) 时调用。组件卸载时用默认的 dispose(false)：只清理、不回调，
 * 避免卸载后还去改状态。
 */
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
      // pointerup/cancel 之后浏览器可能已经自行释放捕获，这里失败属正常。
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
    // 合成/测试目标无法捕获时仍要保证监听能被摘掉。
  }

  return (notifyCancel = false) => stop(notifyCancel);
}
