"use client";

/**
 * Connection status light: small dots reporting whether the active text/
 * image/video/tts provider is reachable. Originally the project workspace
 * sidebar's "connection dots"; reused as-is on the creation home top bar
 * (2026-09-13, creation-home connection wiring) instead of a second
 * implementation — same fetch, same visual language, same busy-spin behavior
 * whenever a `projectId` is available to scope the task query to.
 */

import { api } from "@/lib/api";
import { activitySnapshot, isActivityBusy, subscribeActivity } from "@/lib/client/activity";
import { busyKindsFromTasks, connectionEntries } from "@/lib/client/connectionIndicators";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";

interface ConnectionStatus {
  providerName: string;
  state: "connected" | "disconnected" | "unknown";
}

/**
 * Bottom-left activity light. It spins while real backend work is in flight —
 * any task that is pending/running, or a generation request still mid-POST —
 * and settles to a static dot once everything finishes, fails, or is cancelled.
 * Driven by the shared task queue, so it reflects every generation surface.
 */
function ConnectionDot({ busy, color }: { busy: boolean; color: string }) {
  return busy ? (
    <span className="inline-block h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-2 border-status-success/30 border-t-status-success" />
  ) : (
    <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${color}`} />
  );
}

export interface ConnectionStatusLightProps {
  /** Scopes the default-model lookup and (with it) the busy-task poll. Omit
   * on surfaces with no current project (e.g. the creation home). */
  projectId?: string;
  className?: string;
}

export function ConnectionStatusLight({ projectId, className }: ConnectionStatusLightProps) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const activity = useSyncExternalStore(subscribeActivity, activitySnapshot, activitySnapshot);
  const hasLocalActivity = Object.values(activity).some((count) => count > 0);
  const status = useQuery({
    queryKey: ["connections", projectId ?? null],
    queryFn: () =>
      api<{ connections: Record<string, ConnectionStatus | null> }>(
        projectId ? `/api/status/connections?projectId=${projectId}` : "/api/status/connections",
      ),
    refetchInterval: hasLocalActivity ? 12000 : 30000,
  });
  const tasks = useQuery({
    queryKey: ["tasks", projectId ?? null],
    queryFn: () =>
      api<{ tasks: { type: string; state: string }[] }>(`/api/projects/${projectId}/tasks`),
    enabled: !!projectId,
    refetchInterval: (query) =>
      busyKindsFromTasks(query.state.data?.tasks ?? []).size > 0 || hasLocalActivity ? 1500 : 15000,
  });
  // `activity` is an event signal: each change must trigger a task refresh.
  // biome-ignore lint/correctness/useExhaustiveDependencies: activity intentionally triggers the effect without being read.
  useEffect(() => {
    if (projectId) queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
  }, [activity, projectId, queryClient]);
  const busyKinds = busyKindsFromTasks(tasks.data?.tasks ?? []);

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}>
      {connectionEntries(locale, t).map(({ key, label }) => {
        const conn = status.data?.connections[key] ?? null;
        const busy = busyKinds.has(key) || isActivityBusy(key);
        const color =
          conn?.state === "connected"
            ? "bg-status-success"
            : conn?.state === "disconnected"
              ? "bg-status-danger"
              : conn?.state === "unknown"
                ? "bg-status-warning"
                : "bg-fg-subtle";
        const title = conn
          ? `${label}: ${conn.providerName} — ${
              conn.state === "connected"
                ? t.connected
                : conn.state === "disconnected"
                  ? t.disconnected
                  : "?"
            }`
          : `${label}: ${t.notConfigured}`;
        return (
          <span key={key} className="flex items-center gap-1" title={title}>
            <ConnectionDot busy={busy} color={color} />
            <span
              className="whitespace-nowrap text-10 text-fg-muted truncate max-w-[100px]"
              data-rail-collapsible
            >
              {label}
            </span>
          </span>
        );
      })}
    </div>
  );
}
