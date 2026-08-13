import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_AUTO_DISMISS_MS,
  FEEDBACK_MAX_QUEUED,
  FEEDBACK_MAX_VISIBLE,
  useFeedbackStore,
} from "./feedbackStore";
import { transitionStaging } from "./stagingBuffer";
import { useStatusAnnouncerStore } from "./statusAnnouncerStore";
import { registerUndoAction, resetUndoRegistry, runUndoAction } from "./undoRegistry";

describe("feedback primitives", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    useFeedbackStore.getState().reset();
    useStatusAnnouncerStore.getState().reset();
    resetUndoRegistry();
  });

  it("enforces visible and queued capacity, counts drops, and promotes with a fresh expiry", () => {
    const store = useFeedbackStore.getState();
    for (let index = 0; index < FEEDBACK_MAX_VISIBLE + FEEDBACK_MAX_QUEUED; index += 1) {
      store.notify({ tone: "success", message: `message-${index}` });
    }
    store.notify({ tone: "success", message: "dropped" });
    expect(useFeedbackStore.getState().visible).toHaveLength(5);
    expect(useFeedbackStore.getState().queued).toHaveLength(20);
    expect(useFeedbackStore.getState().droppedCount).toBe(1);

    vi.setSystemTime(2_000);
    const firstId = useFeedbackStore.getState().visible[0]!.id;
    store.dismiss(firstId);
    const promoted = useFeedbackStore.getState().visible.at(-1)!;
    expect(promoted.message).toBe("message-5");
    expect(promoted.dismissAt).toBe(2_000 + FEEDBACK_AUTO_DISMISS_MS.success!);
  });

  it("merges only entries with the same explicit merge key", () => {
    const store = useFeedbackStore.getState();
    const first = store.notify({ tone: "warning", message: "saved", mergeKey: "save" });
    store.notify({ tone: "warning", message: "saved", mergeKey: "save" });
    store.notify({ tone: "warning", message: "saved" });
    expect(first.id).toBe(useFeedbackStore.getState().visible[0]!.id);
    expect(useFeedbackStore.getState().visible[0]!.count).toBe(2);
    expect(useFeedbackStore.getState().visible).toHaveLength(2);
  });

  it("validates inputs and keeps errors persistent", () => {
    const store = useFeedbackStore.getState();
    expect(() => store.notify({ tone: "info", message: " " })).toThrow(TypeError);
    const entry = store.notify({ tone: "error", message: "failed" });
    expect(useFeedbackStore.getState().visible[0]!.dismissAt).toBeNull();
    entry.dismiss();
    expect(useFeedbackStore.getState().visible).toHaveLength(0);
  });

  it("keeps the named auto-dismiss policy exhaustive", () => {
    expect(FEEDBACK_AUTO_DISMISS_MS).toEqual({
      success: 4000,
      info: 4000,
      warning: 6000,
      error: null,
    });
  });

  it("keeps announcer channels separate and refreshes identical text", () => {
    const announcer = useStatusAnnouncerStore.getState();
    announcer.announce("saved");
    const firstNonce = useStatusAnnouncerStore.getState().nonce;
    announcer.announce("saved", "assertive");
    expect(useStatusAnnouncerStore.getState()).toMatchObject({
      politeText: "saved",
      assertiveText: "saved",
      nonce: firstNonce + 1,
    });
    announcer.announce("   ");
    expect(useStatusAnnouncerStore.getState().nonce).toBe(firstNonce + 1);
    expect(() => announcer.announce("x", "loud" as never)).toThrow(TypeError);
  });

  it("enforces staging terminal transitions", () => {
    expect(transitionStaging("staged", "accept")).toBe("accepted");
    expect(transitionStaging("staged", "keepOnly")).toBe("keptOnly");
    expect(transitionStaging("staged", "discard")).toBe("discarded");
    expect(() => transitionStaging("accepted", "discard")).toThrow();
  });

  it("registers, consumes, expires, and contains undo commands", async () => {
    const execute = vi.fn(async () => ({ ok: true as const }));
    registerUndoAction({ id: "one", scope: "test", label: "Undo", execute });
    expect(await runUndoAction("missing")).toEqual({ ok: false, reason: "not_found" });
    expect(await runUndoAction("one")).toEqual({ ok: true });
    expect(await runUndoAction("one")).toEqual({ ok: false, reason: "not_found" });
    expect(execute).toHaveBeenCalledTimes(1);

    registerUndoAction({ id: "expired", scope: "test", label: "Undo", execute, expiresAt: 2_000 });
    vi.setSystemTime(3_000);
    expect(await runUndoAction("expired")).toEqual({ ok: false, reason: "expired" });
    expect(() =>
      registerUndoAction({ id: "duplicate", scope: "test", label: "Undo", execute }),
    ).not.toThrow();
    expect(() =>
      registerUndoAction({ id: "duplicate", scope: "test", label: "Undo", execute }),
    ).toThrow();
    expect(() =>
      registerUndoAction({ id: "past", scope: "test", label: "Undo", execute, expiresAt: 999 }),
    ).toThrow();

    registerUndoAction({
      id: "throws",
      scope: "test",
      label: "Undo",
      execute: async () => {
        throw new Error("business failure");
      },
    });
    expect(await runUndoAction("throws")).toEqual({ ok: false, reason: "execute_threw" });
  });
});
