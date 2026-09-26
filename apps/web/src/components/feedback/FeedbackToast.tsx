"use client";

import type { FeedbackEntry } from "@/lib/feedback/types";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";

interface FeedbackToastProps {
  entry: FeedbackEntry;
  onDismiss: () => void;
}

// §2.4/§5.8: the toast body (background, text, border, close affordance) stays
// neutral; only the status icon carries the semantic color. The previous
// light-mode-only `bg-*-50 text-*-950` pair rendered an unreadable light toast
// on the dark theme, so the tone map now exposes just the tinted icon.
const toneIconClasses = {
  success: "text-status-success-fg",
  info: "text-accent-fg",
  warning: "text-status-warning-fg",
  error: "text-status-danger-fg",
} as const;

const TONE_ICONS = {
  success: "✓",
  info: "i",
  warning: "!",
  error: "×",
} as const;

export function FeedbackToast({ entry, onDismiss }: FeedbackToastProps) {
  const { t } = useI18n();
  return (
    <article
      data-feedback-id={entry.id}
      data-feedback-tone={entry.tone}
      className="pointer-events-auto flex max-w-sm items-start gap-3 rounded-xl border border-line bg-raised px-4 py-3 shadow-menu"
    >
      <span
        aria-hidden="true"
        className={`mt-0.5 shrink-0 text-14 leading-none ${toneIconClasses[entry.tone]}`}
      >
        {TONE_ICONS[entry.tone]}
      </span>
      <div className="min-w-0 flex-1 text-13 text-fg">
        <p>{entry.message}</p>
        {entry.count > 1 ? (
          <span aria-label={`${entry.count} occurrences`}>×{entry.count}</span>
        ) : null}
        {entry.action ? (
          <button
            type="button"
            data-feedback-action-kind={entry.action.kind}
            className="btn btn-sm mt-2"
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
        className="shrink-0 text-15 leading-none text-fg-muted hover:text-fg"
      >
        ×
      </button>
    </article>
  );
}
