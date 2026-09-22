// @vitest-environment jsdom
import { act } from "react";
import { useState } from "react";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModalDialog } from "./useModalDialog";

/*
 * D-010 (UI-01): the hook is the single owner of showModal/close. React never
 * renders the `open` attribute, close events bridge to onClose, and an
 * unstable onClose identity never re-runs the open/close effect (async data
 * refreshes must not reset input focus).
 *
 * jsdom implements the dialog element but not showModal/close semantics, so
 * the tests install a minimal shim that records the calls and keeps `open` in
 * sync like a real browser would.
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
 * Outer component holds the open state so tests can toggle it; the inner one
 * mounts the hook. `rerenderWithNewOnClose` re-renders the SAME tree with a
 * fresh onClose identity — simulating an async data refresh.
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
    expect(harness.state.showModalCalls).toBe(1); // already open → no double showModal
  });

  it("open=false closes through the hook exactly once (parent-initiated close)", () => {
    const onClose = vi.fn();
    const harness = mountHarness(onClose);
    expect(harness.state.closeCalls).toBe(0);
    harness.setOpen(false);
    // The parent already knows it closed (it flipped open) — the hook closes
    // the native dialog exactly once; the close-event bridge is for
    // parent-uninitiated closes (Escape/backdrop), asserted separately.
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
    // Async-refresh re-renders must not churn showModal/close (which would
    // reset input focus mid-editing).
    expect(harness.state.showModalCalls).toBe(showModalBefore);
    expect(harness.state.closeCalls).toBe(closeBefore);
  });

  it("unmount while open closes the dialog (no native leak)", () => {
    const harness = mountHarness();
    const dialog = harness.dialog;
    act(() => root.unmount());
    expect(dialog.open).toBe(false);
  });
});
