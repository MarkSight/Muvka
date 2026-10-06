"use client";

import { type RefObject, useEffect, useRef } from "react";

/**
 * 原生 `dialog` 的模态生命周期 owner：`showModal`/`close` 只由本 hook 调用。
 *
 * 数据通道：父组件传入的 `open`（只读）→ 本 hook → 原生 `showModal`/`close`；原生 `close` 事件
 * （Escape、点 backdrop）→ `onClose` 桥回父组件。React 从不渲染 `open` 属性：两个写者抢同一个状态
 * 正是弹窗静默停在非模态的原因（UI-01，见 docs/designs/2026-09-21-product-review.md）。
 * 焦点圈定、Escape、关闭后的焦点恢复都由原生 `dialog` 负责，本 hook 不自建替代实现。
 * `onClose` 存在 ref 里，effect 只依赖 `open`：父组件异步刷新导致回调标识变化时不会重跑 open/close，
 * 编辑中的输入焦点不会被重置。
 * 卸载清理：摘掉 `close` 监听，并关闭仍打开的弹窗，不让原生模态残留在页面外。
 * 调用方注意：不要在 JSX 上写 `open={...}`，`ref` 必须挂到 `dialog` 元素上。
 */
export function useModalDialog(
  open: boolean,
  onClose?: () => void,
  initialFocus?: RefObject<HTMLElement | null>,
) {
  const ref = useRef<HTMLDialogElement>(null);
  const onCloseRef = useRef(onClose);
  const initialFocusRef = useRef(initialFocus);
  initialFocusRef.current = initialFocus;
  // 每次渲染写入最新回调，让 effect 不必把它列进依赖。
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    let previousFocus: HTMLElement | null = null;
    // 加 `dialog.open` 判断是为了幂等：重复渲染或 effect 重跑时不会对已打开的弹窗再调一次 `showModal`
    // （浏览器会抛 InvalidStateError），也不会对已关闭的弹窗再调 `close` 触发多余的 `close` 事件。
    if (open && !dialog.open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      dialog.showModal();
      const target = initialFocusRef.current?.current;
      if (target && dialog.contains(target)) target.focus({ preventScroll: true });
    }
    if (!open && dialog.open) dialog.close();
    // 原生 `close` 事件是排队异步派发的：StrictMode 双跑 effect 时，第一遍清理 `dialog.close()` 排队的事件
    // 会在第二遍 `showModal()` 之后才到。此时弹窗已重新打开，不是用户关闭，必须忽略；
    // 真正的 Escape / 点遮罩到达时弹窗已处于关闭状态，仍正常上报。
    const handleClose = () => {
      if (dialog.open) return;
      onCloseRef.current?.();
    };
    dialog.addEventListener("close", handleClose);
    return () => {
      dialog.removeEventListener("close", handleClose);
      // 卸载时弹窗若还开着，原生模态会留在 DOM 上挡住交互，这里主动关掉。
      if (dialog.open) dialog.close();
      // React 卸载先移除 DOM 再执行 effect cleanup，浏览器此时可能无法自动恢复。
      // 只恢复仍在当前文档里的触发点，不覆盖已经消失或被禁用的上下文。
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [open]);
  return ref;
}
