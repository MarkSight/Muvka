import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_AUTO_DISMISS_MS,
  FEEDBACK_MAX_QUEUED,
  FEEDBACK_MAX_VISIBLE,
  useFeedbackStore,
} from "./feedbackStore";
import { useStatusAnnouncerStore } from "./statusAnnouncerStore";

describe("feedback primitives", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    useFeedbackStore.getState().reset();
    useStatusAnnouncerStore.getState().reset();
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
});
