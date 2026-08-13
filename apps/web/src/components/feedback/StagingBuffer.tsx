"use client";

import {
  type StagingActionKind,
  type StagingState,
  transitionStaging,
} from "@/lib/feedback/stagingBuffer";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { useEffect, useRef, useState } from "react";
import { InlineFailureState } from "./InlineFailureState";

const STATUS_ROLE = "status";

interface StagingBufferProps {
  preview: React.ReactNode;
  onAccept: () => Promise<void> | void;
  onKeepOnly: () => Promise<void> | void;
  onDiscard: () => Promise<void> | void;
  acceptLabel?: string;
  keepOnlyLabel?: string;
  discardLabel?: string;
  disabled?: boolean;
}

export function StagingBuffer({
  preview,
  onAccept,
  onKeepOnly,
  onDiscard,
  acceptLabel,
  keepOnlyLabel,
  discardLabel,
  disabled = false,
}: StagingBufferProps) {
  const { t } = useI18n();
  const [state, setState] = useState<StagingState>("staged");
  const [busy, setBusy] = useState(false);
  const [failedAction, setFailedAction] = useState<StagingActionKind | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => cardRef.current?.focus(), []);

  const callbacks: Record<StagingActionKind, () => Promise<void> | void> = {
    accept: onAccept,
    keepOnly: onKeepOnly,
    discard: onDiscard,
  };

  const run = async (action: StagingActionKind) => {
    if (busy || state !== "staged") return;
    setBusy(true);
    setFailedAction(null);
    try {
      await callbacks[action]();
      setState(transitionStaging("staged", action));
    } catch {
      setFailedAction(action);
    } finally {
      setBusy(false);
    }
  };

  const retry = failedAction ? () => void run(failedAction) : undefined;
  if (state !== "staged") {
    const status =
      state === "accepted"
        ? t.feedbackAccepted
        : state === "keptOnly"
          ? t.feedbackKeptOnly
          : t.feedbackDiscarded;
    return (
      <div ref={cardRef} tabIndex={-1} data-staging-state={state} className="rounded border p-4">
        <div>{React.Children.toArray(preview)}</div>
        <p role={STATUS_ROLE} className="mt-3">
          {status}
        </p>
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      data-staging-state={state}
      aria-busy={busy}
      className="rounded border p-4"
    >
      <div>{React.Children.toArray(preview)}</div>
      {failedAction ? (
        <div className="mt-3">
          <InlineFailureState
            message={t.feedbackStagingFailed}
            code="staging:write_failed"
            onRetry={retry}
          />
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" disabled={disabled || busy} onClick={() => void run("accept")}>
          {acceptLabel ?? t.feedbackAccept}
        </button>
        <button type="button" disabled={disabled || busy} onClick={() => void run("keepOnly")}>
          {keepOnlyLabel ?? t.feedbackKeepOnly}
        </button>
        <button type="button" disabled={disabled || busy} onClick={() => void run("discard")}>
          {discardLabel ?? t.feedbackDiscard}
        </button>
      </div>
    </div>
  );
}
