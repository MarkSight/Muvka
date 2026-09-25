"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export interface InlineDiffLabels {
  accept?: string;
  reject?: string;
}

export interface InlineDiffSpanProps {
  before: string;
  after: string;
  onAccept: () => void;
  onReject: () => void;
  labels?: InlineDiffLabels;
}

export function InlineDiffSpan({ before, after, onAccept, onReject, labels }: InlineDiffSpanProps) {
  const { t } = useI18n();
  const acceptLabel = labels?.accept ?? t.rewriteAccept;
  const rejectLabel = labels?.reject ?? t.rewriteReject;

  return (
    <span className="inline-flex items-baseline gap-1" aria-live="polite">
      <del className="text-[rgb(var(--mal-diff-del-fg))]/80">{before}</del>
      <mark className="rounded-mark bg-[rgb(var(--mal-diff-add-bg))] px-0.5 text-[rgb(var(--mal-diff-add-fg))]">
        {after}
      </mark>
      <span className="ml-1 inline-flex gap-1">
        <button
          type="button"
          className="btn-ghost text-xs"
          aria-label={acceptLabel}
          onClick={onAccept}
        >
          {acceptLabel}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          aria-label={rejectLabel}
          onClick={onReject}
        >
          {rejectLabel}
        </button>
      </span>
    </span>
  );
}
