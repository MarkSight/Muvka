// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { useState } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModalDialog } from "./useModalDialog";

/*
 * D-010（UI-01）：这个 hook 是 showModal/close 的唯一 owner。React 从不渲染 `open` 属性，
 * 原生 close 事件桥接到 onClose；onClose 引用不稳定时不会重跑开关效果
 * （异步数据刷新不得重置输入焦点）。
 *
 * jsdom 实现了 dialog 元素，但没有 showModal/close 的语义，所以测试装了一层最小 shim：
 * 记录调用次数，并像真实浏览器那样同步 `open`。
 */

interface DialogShimState {
  showModalCalls: number;
  closeCalls: number;
  closeListeners: Set<EventListener>;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function installDialogShim(): Map<HTMLDialogElement, DialogShimState> {
  const states = new Map<HTMLDialogElement, DialogShimState>();
  const stateOf = (dialog: HTMLDialogElement): DialogShimState => {
    let state = states.get(dialog);
    if (!state) {
      state = { showModalCalls: 0, closeCalls: 0, closeListeners: new Set() };
      states.set(dialog, state);
    }
    return state;
  };
  HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement & { open: boolean }) {
    stateOf(this).showModalCalls += 1;
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function (this: HTMLDialogElement & { open: boolean }) {
    stateOf(this).closeCalls += 1;
    if (!this.open) return;
    this.open = false;
    for (const listener of [...stateOf(this).closeListeners]) {
      listener.call(this, new Event("close"));
    }
  };
  const originalAdd = HTMLDialogElement.prototype.addEventListener;
  const originalRemove = HTMLDialogElement.prototype.removeEventListener;
  HTMLDialogElement.prototype.addEventListener = function (
    this: HTMLDialogElement,
    type: string,
    listener: EventListenerOrEventListenerObject,
    ...rest: [boolean | AddEventListenerOptions | undefined]
  ) {
    if (type === "close") stateOf(this).closeListeners.add(listener as EventListener);
    return originalAdd.call(this, type, listener, ...rest);
  };
  HTMLDialogElement.prototype.removeEventListener = function (
    this: HTMLDialogElement,
    type: string,
    listener: EventListenerOrEventListenerObject,
    ...rest: [boolean | EventListenerOptions | undefined]
  ) {
    stateOf(this).closeListeners.delete(listener as EventListener);
    return originalRemove.call(this, type, listener, ...rest);
  };
  return states;
}

let host: HTMLElement;
let root: Root;
let states: Map<HTMLDialogElement, DialogShimState>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  states = installDialogShim();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

/**
 * 外层组件持有 open 状态以便用例切换，内层组件挂载 hook。
 * `rerenderWithNewOnClose` 用新的 onClose 引用重渲染同一棵树，模拟异步数据刷新。
 */
function mountHarness(initialOnClose?: () => void): {
  dialog: HTMLDialogElement;
  state: DialogShimState;
  setOpen: (open: boolean) => void;
  rerenderWithNewOnClose: () => void;
} {
  function Outer({ onClose }: { onClose?: () => void }) {
    const [open, setOpen] = useState(true);
    setOpenRef.current = setOpen;
    return <Inner open={open} onClose={onClose} />;
  }
  const setOpenRef: { current: (open: boolean) => void } = { current: () => {} };
  let onCloseImpl = initialOnClose;

  function Inner({ open, onClose }: { open: boolean; onClose?: () => void }) {
    const ref = useModalDialog(open, onClose);
    return <dialog ref={ref} data-test-dialog="true" />;
  }

  act(() => root.render(<Outer onClose={onCloseImpl} />));
  const dialog = document.querySelector<HTMLDialogElement>("[data-test-dialog]")!;
  return {
    dialog,
    state: states.get(dialog)!,
    setOpen: (open) => act(() => setOpenRef.current(open)),
    rerenderWithNewOnClose: () => {
      const previous = onCloseImpl;
      onCloseImpl = previous ? () => previous() : vi.fn();
      act(() => root.render(<Outer onClose={onCloseImpl} />));
    },
  };
}

describe("useModalDialog (D-010)", () => {
  it("open=true drives showModal exactly once (the hook owns the open attribute)", () => {
    const harness = mountHarness();
    expect(harness.state.showModalCalls).toBe(1);
    expect(harness.dialog.open).toBe(true);
    harness.setOpen(true);
    expect(harness.state.showModalCalls).toBe(1); // 已经打开 → 不重复 showModal
  });

  it("open=false closes through the hook exactly once (parent-initiated close)", () => {
    const onClose = vi.fn();
    const harness = mountHarness(onClose);
    expect(harness.state.closeCalls).toBe(0);
    harness.setOpen(false);
    // 父组件自己把 open 翻成 false，本来就知道要关了：hook 只关原生对话框一次；
    // close 事件桥接是给父组件没发起的关闭（Escape、点遮罩）用的，另有用例断言。
    expect(harness.state.closeCalls).toBe(1);
    expect(harness.dialog.open).toBe(false);
  });

  it("native Escape (dialog.close) bridges to onClose exactly once", () => {
    const onClose = vi.fn();
    const harness = mountHarness(onClose);
    act(() => harness.dialog.close());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("an unstable onClose identity never re-runs the open/close effect", () => {
    const harness = mountHarness();
    const showModalBefore = harness.state.showModalCalls;
    const closeBefore = harness.state.closeCalls;
    harness.rerenderWithNewOnClose();
    harness.rerenderWithNewOnClose();
    // 异步刷新引起的重渲染不得反复调用 showModal/close：
    // 那会在编辑过程中重置输入焦点。
    expect(harness.state.showModalCalls).toBe(showModalBefore);
    expect(harness.state.closeCalls).toBe(closeBefore);
  });

  it("unmount while open closes the dialog (no native leak)", () => {
    const harness = mountHarness();
    const dialog = harness.dialog;
    act(() => root.unmount());
    expect(dialog.open).toBe(false);
  });

  it("StrictMode double-effect: the queued close event of the first cleanup is not a user close", async () => {
    // 真实浏览器的 close 事件是排队异步派发的（在 showModal 重开之后才到），jsdom shim 默认同步派发，
    // 复现不出来；这里把 close 改成「同步关、事件排队」。
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement & { open: boolean }) {
      if (!this.open) return;
      this.open = false;
      setTimeout(() => this.dispatchEvent(new Event("close")), 0);
    };
    const onClose = vi.fn();
    function Strict() {
      const ref = useModalDialog(true, onClose);
      return <dialog ref={ref} data-test-dialog="true" />;
    }
    act(() =>
      root.render(
        <StrictMode>
          <Strict />
        </StrictMode>,
      ),
    );
    const dialog = document.querySelector<HTMLDialogElement>("[data-test-dialog]")!;
    expect(dialog.open).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);
  });

  it("Escape (queued close event after the dialog is already closed) still reports onClose", async () => {
    const onClose = vi.fn();
    const harness = mountHarness(onClose);
    harness.dialog.open = false;
    act(() => {
      harness.dialog.dispatchEvent(new Event("close"));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
