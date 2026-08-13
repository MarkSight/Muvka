import { create } from "zustand";
import type { FeedbackEntry, FeedbackHandle, FeedbackInput, FeedbackTone } from "./types";

export const FEEDBACK_MAX_VISIBLE = 5;
export const FEEDBACK_MAX_QUEUED = 20;
export const FEEDBACK_AUTO_DISMISS_MS: Record<FeedbackTone, number | null> = {
  success: 4000,
  info: 4000,
  warning: 6000,
  error: null,
};

interface FeedbackState {
  visible: FeedbackEntry[];
  queued: FeedbackEntry[];
  droppedCount: number;
  mounted: boolean;
  notify: (input: FeedbackInput) => FeedbackHandle;
  dismiss: (id: string) => void;
  setMounted: (mounted: boolean) => void;
  reset: () => void;
}

let sequence = 0;

function createId() {
  sequence += 1;
  return `feedback-${Date.now()}-${sequence}`;
}

function validateInput(input: FeedbackInput) {
  if (!input || typeof input !== "object") {
    throw new TypeError("feedback input must be an object");
  }
  if (!Object.hasOwn(FEEDBACK_AUTO_DISMISS_MS, input.tone)) {
    throw new TypeError(`feedback tone is invalid: ${String(input.tone)}`);
  }
  if (typeof input.message !== "string" || input.message.trim() === "") {
    throw new TypeError("feedback message must be a non-empty string");
  }
  if (input.action) {
    if (!Object.hasOwn({ undo: true, view: true, retry: true, custom: true }, input.action.kind)) {
      throw new TypeError(`feedback action kind is invalid: ${String(input.action.kind)}`);
    }
    if (typeof input.action.label !== "string" || input.action.label.trim() === "") {
      throw new TypeError("feedback action label must be a non-empty string");
    }
    if (typeof input.action.onAction !== "function") {
      throw new TypeError("feedback action onAction must be a function");
    }
  }
}

function makeEntry(input: FeedbackInput, now: number): FeedbackEntry {
  const delay = FEEDBACK_AUTO_DISMISS_MS[input.tone];
  return {
    ...input,
    id: createId(),
    count: 1,
    createdAt: now,
    updatedAt: now,
    dismissAt: delay === null ? null : now + delay,
  };
}

function makeHandle(id: string): FeedbackHandle {
  return {
    id,
    dismiss: () => useFeedbackStore.getState().dismiss(id),
  };
}

export const useFeedbackStore = create<FeedbackState>((set) => ({
  visible: [],
  queued: [],
  droppedCount: 0,
  mounted: false,
  notify: (input) => {
    validateInput(input);
    const now = Date.now();
    let handle: FeedbackHandle | undefined;
    set((state) => {
      const existing = [...state.visible, ...state.queued].find(
        (entry) => input.mergeKey !== undefined && entry.mergeKey === input.mergeKey,
      );
      if (existing) {
        const updated: FeedbackEntry = {
          ...existing,
          count: existing.count + 1,
          updatedAt: now,
          dismissAt: autoDismissAt(existing.tone, now),
        };
        const visible = state.visible.map((entry) => (entry.id === existing.id ? updated : entry));
        const queued = state.queued.map((entry) => (entry.id === existing.id ? updated : entry));
        handle = makeHandle(existing.id);
        return { visible, queued };
      }

      const entry = makeEntry(input, now);
      handle = makeHandle(entry.id);
      if (state.visible.length < FEEDBACK_MAX_VISIBLE) {
        return { visible: [...state.visible, entry] };
      }
      if (state.queued.length < FEEDBACK_MAX_QUEUED) {
        return { queued: [...state.queued, entry] };
      }
      return { droppedCount: state.droppedCount + 1 };
    });
    if (!handle) throw new Error("feedback internal notify failed");
    return handle;
  },
  dismiss: (id) =>
    set((state) => {
      const visibleIndex = state.visible.findIndex((entry) => entry.id === id);
      if (visibleIndex >= 0) {
        const visible = state.visible.filter((entry) => entry.id !== id);
        const [next, ...queued] = state.queued;
        if (!next) return { visible };
        const now = Date.now();
        const promoted: FeedbackEntry = {
          ...next,
          dismissAt: autoDismissAt(next.tone, now),
          updatedAt: now,
        };
        return { visible: [...visible, promoted], queued };
      }
      if (state.queued.some((entry) => entry.id === id)) {
        return { queued: state.queued.filter((entry) => entry.id !== id) };
      }
      return state;
    }),
  setMounted: (mounted) => set({ mounted }),
  reset: () => {
    sequence = 0;
    set({ visible: [], queued: [], droppedCount: 0, mounted: false });
  },
}));

function autoDismissAt(tone: FeedbackTone, now: number) {
  const delay = FEEDBACK_AUTO_DISMISS_MS[tone];
  return delay === null ? null : now + delay;
}
