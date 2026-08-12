"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

export interface InlineFailureStateProps {
  message: string;
  code?: string;
  onRetry?: () => void;
  onViewDetails?: () => void;
  retryLabel?: string;
  viewDetailsLabel?: string;
}

export function InlineFailureState({
  message,
  code,
  onRetry,
  onViewDetails,
  retryLabel,
  viewDetailsLabel,
}: InlineFailureStateProps) {
  const { t } = useI18n();
  return (
    <div role="alert" className="rounded border border-rose-300 bg-rose-50 p-3 text-rose-950">
      <p>{message}</p>
      {code ? <small data-failure-code>{code}</small> : null}
      {onRetry || onViewDetails ? (
        <div className="mt-2 flex gap-2">
          {onRetry ? (
            <button type="button" onClick={onRetry}>
              {retryLabel ?? t.feedbackRetry}
            </button>
          ) : null}
          {onViewDetails ? (
            <button type="button" onClick={onViewDetails}>
              {viewDetailsLabel ?? t.feedbackViewDetails}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
