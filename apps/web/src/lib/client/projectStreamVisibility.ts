/**
 * 项目页常驻 SSE 的「可见才连」生命周期：页面隐藏持续 30 秒后关流，重新可见时重开并补一次回调。
 *
 * 原因：HTTP/1.1 对同源只允许 6 条并发连接，同一浏览器里多个 Production 标签页各自常驻
 * 若干条 SSE 会占满配额，新页面的 load 请求因此挂起（D-084）。后台标签页不需要实时推送，
 * 重新可见时由 `onReconnect` 做一次缓存失效补齐断开期间丢失的事件。
 * 短暂切走（小于宽限期）不断流，避免来回切换时反复重连。
 */

export const HIDDEN_STREAM_GRACE_MS = 30_000;

interface ClosableStream {
  close(): void;
}

export interface KeepStreamWhileVisibleOptions {
  /** 建立连接并挂好事件处理函数，返回可关闭的流。 */
  open: () => ClosableStream;
  /** 因隐藏断流后重新可见并重连时调用一次；首次连接与「宽限期内切回」不调用。 */
  onReconnect?: () => void;
  hiddenGraceMs?: number;
}

/** 返回清理函数：关闭当前流、取消计时器并摘掉可见性监听。 */
export function keepStreamWhileVisible(options: KeepStreamWhileVisibleOptions): () => void {
  const { open, onReconnect, hiddenGraceMs = HIDDEN_STREAM_GRACE_MS } = options;
  let stream: ClosableStream | null = open();
  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  const clearHideTimer = () => {
    if (hideTimer === null) return;
    clearTimeout(hideTimer);
    hideTimer = null;
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      if (!stream || hideTimer !== null) return;
      hideTimer = setTimeout(() => {
        hideTimer = null;
        stream?.close();
        stream = null;
      }, hiddenGraceMs);
      return;
    }
    clearHideTimer();
    if (stream) return;
    stream = open();
    onReconnect?.();
  };

  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => {
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    clearHideTimer();
    stream?.close();
    stream = null;
  };
}
