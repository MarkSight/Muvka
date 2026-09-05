"use client";

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

const STATE_COLORS: Record<string, string> = {
  idle: "bg-zinc-700 text-zinc-300",
  // A task's own "pending" means it's admitted and waiting on a scheduler
  // slot, not merely idle — give it the same treatment as "queued" so it
  // reads as active waiting rather than "nothing happening".
  pending: "bg-amber-900 text-amber-300",
  queued: "bg-amber-900 text-amber-300",
  generating: "bg-blue-900 text-blue-300",
  running: "bg-blue-900 text-blue-300",
  succeeded: "bg-emerald-900 text-emerald-300",
  failed: "bg-red-900 text-red-300",
  cancelled: "bg-zinc-800 text-zinc-500",
  remote_pending: "bg-cyan-950 text-cyan-300",
  abandoned_pending: "bg-violet-950 text-violet-300",
  expired: "bg-zinc-800 text-zinc-400",
  ignored: "bg-zinc-800 text-zinc-400",
  // Promo batch / reconciliation states beyond the shared TaskState set.
  completed: "bg-emerald-900 text-emerald-300",
  completed_with_failures: "bg-amber-900 text-amber-300",
  stopping: "bg-blue-900 text-blue-300",
  stopped: "bg-zinc-800 text-zinc-400",
  blocked: "bg-red-900 text-red-300",
  waiting: "bg-amber-900 text-amber-300",
  approved: "bg-emerald-900 text-emerald-300",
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
  return (
    <span
      className={`chip inline-flex items-center gap-1 ${STATE_COLORS[state] ?? STATE_COLORS.idle}`}
      title={state === "failed" && error ? error : undefined}
    >
      {showSpinner && SPINNING_STATES.has(state) && (
        <span className="h-2 w-2 animate-spin rounded-full border border-current border-t-transparent" />
      )}
      {label}
    </span>
  );
}
