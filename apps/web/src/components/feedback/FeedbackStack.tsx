"use client";

import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { useEffect } from "react";
import { FeedbackToast } from "./FeedbackToast";

export function FeedbackStack() {
  const { t } = useI18n();
  const visible = useFeedbackStore((state) => state.visible);
  const dismiss = useFeedbackStore((state) => state.dismiss);

  useEffect(() => {
    const timers = visible.flatMap((entry) => {
      if (entry.dismissAt === null) return [];
      return [
        window.setTimeout(() => dismiss(entry.id), Math.max(0, entry.dismissAt - Date.now())),
      ];
    });
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [dismiss, visible]);

  if (visible.length === 0) return null;
  return (
    <div
      data-feedback-stack
      className="pointer-events-none fixed bottom-16 right-4 z-menu max-w-[min(480px,calc(100vw-2rem))] flex flex-col gap-2"
      aria-label={t.feedbackLabel}
    >
      {visible.map((entry) => (
        <FeedbackToast key={entry.id} entry={entry} onDismiss={() => dismiss(entry.id)} />
      ))}
    </div>
  );
}
