"use client";

import type { FeedbackEntry } from "@/lib/feedback/types";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";

interface FeedbackToastProps {
  entry: FeedbackEntry;
  onDismiss: () => void;
}

const toneClasses = {
  success: "border-emerald-300 bg-emerald-50 text-emerald-950",
  info: "border-sky-300 bg-sky-50 text-sky-950",
  warning: "border-amber-300 bg-amber-50 text-amber-950",
  error: "border-rose-300 bg-rose-50 text-rose-950",
} as const;

export function FeedbackToast({ entry, onDismiss }: FeedbackToastProps) {
  const { t } = useI18n();
  return (
    <article
      data-feedback-id={entry.id}
      data-feedback-tone={entry.tone}
      className={`pointer-events-auto flex max-w-sm items-start gap-3 rounded-lg border px-4 py-3 shadow-lg ${toneClasses[entry.tone]}`}
    >
      <div className="min-w-0 flex-1">
        <p>{entry.message}</p>
        {entry.count > 1 ? (
          <span aria-label={`${entry.count} occurrences`}>×{entry.count}</span>
        ) : null}
        {entry.action ? (
          <button
            type="button"
            data-feedback-action-kind={entry.action.kind}
            className="mt-2 rounded border border-current px-2 py-1 text-sm font-medium"
            onClick={() => {
              void entry.action?.onAction();
            }}
          >
            {entry.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        aria-label={t.feedbackDismiss}
        onClick={onDismiss}
        className="text-lg leading-none"
      >
        ×
      </button>
    </article>
  );
}
