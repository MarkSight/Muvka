"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

// D-006 (docs/designs/2026-09-25-视觉规范.md §2.4): generation-object status
// only ever reads as five states — queued (neutral) / running (orange) /
// awaiting (teal) / succeeded (green) / failed (red) — plus a neutral
// tertiary treatment for cancelled/stale. Every state string this component
// is ever called with (shared TaskState set, continuity/candidate states,
// and the batch-reconciliation extras below) maps onto one of those six
// visual groups; none gets its own color.
type StateGroup = "neutral" | "running" | "awaiting" | "success" | "warning" | "danger";

const GROUP_CLASSES: Record<StateGroup, string> = {
  neutral: "bg-chip text-fg-subtle",
  running: "bg-status-running-soft text-status-running-fg",
  awaiting: "bg-status-awaiting-soft text-status-awaiting-fg",
  success: "bg-status-success-soft text-status-success-fg",
  warning: "bg-status-warning-soft text-status-warning-fg",
  danger: "bg-status-danger-soft text-status-danger-fg",
};

const GROUP_DOT_CLASSES: Record<StateGroup, string> = {
  neutral: "bg-fg-subtle",
  running: "bg-status-running",
  awaiting: "bg-status-awaiting",
  success: "bg-status-success",
  warning: "bg-status-warning",
  danger: "bg-status-danger",
};

const STATE_GROUPS: Record<string, StateGroup> = {
  idle: "neutral",
  // A task's own "pending" means it's admitted and waiting on a scheduler
  // slot, not merely idle — group it with "queued" (still neutral: nothing
  // is visibly running yet) rather than "nothing happening".
  pending: "neutral",
  queued: "neutral",
  generating: "running",
  running: "running",
  succeeded: "success",
  failed: "danger",
  // D-006: cancelled reads as neutral tertiary, distinguished by copy/icon
  // rather than its own color.
  cancelled: "neutral",
  // Still actively being produced by a remote worker (grouped with
  // "generating" in videoRemoteRecovery.ts's RECOVERABLE_STATES) — reads as
  // running, not as a user-facing "awaiting" confirmation.
  remote_pending: "running",
  // Background bookkeeping after the local task was already abandoned; no
  // semantic five-state slot fits cleanly, so it stays neutral like
  // cancelled/expired rather than borrowing an active color.
  abandoned_pending: "neutral",
  expired: "neutral",
  ignored: "neutral",
  // Promo batch / reconciliation states beyond the shared TaskState set.
  completed: "success",
  completed_with_failures: "warning",
  stopping: "running",
  stopped: "neutral",
  blocked: "danger",
  waiting: "awaiting",
  approved: "success",
};

const SPINNING_STATES = new Set(["pending", "queued", "generating"]);

export function StateChip({
  state,
  error,
  showSpinner = false,
}: {
  state: string;
  error?: string | null;
  showSpinner?: boolean;
}) {
  const { t } = useI18n();
  const label = (t as Record<string, string>)[`state_${state}`] ?? state;
  const group = STATE_GROUPS[state] ?? "neutral";
  const spinning = showSpinner && SPINNING_STATES.has(state);
  return (
    <span
      className={`chip inline-flex items-center gap-1 ${GROUP_CLASSES[group]}`}
      title={state === "failed" && error ? error : undefined}
    >
      {spinning ? (
        <span className="h-2 w-2 animate-spin rounded-full border border-current border-t-transparent" />
      ) : (
        <span className={`h-2 w-2 shrink-0 rounded-full ${GROUP_DOT_CLASSES[group]}`} />
      )}
      {label}
    </span>
  );
}
