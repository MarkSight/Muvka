"use client";

import { useFeedbackStore } from "./feedbackStore";
import type { FeedbackHandle, FeedbackInput } from "./types";

export function useFeedback(): {
  notify: (input: FeedbackInput) => FeedbackHandle;
  dismiss: (id: string) => void;
} {
  const mounted = useFeedbackStore((state) => state.mounted);
  const notify = useFeedbackStore((state) => state.notify);
  const dismiss = useFeedbackStore((state) => state.dismiss);
  return {
    notify: (input) => {
      if (!mounted) throw new Error("feedback:not_mounted");
      return notify(input);
    },
    dismiss,
  };
}
