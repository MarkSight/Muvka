"use client";

import { StateChip } from "@/components/StateChip";
import { computeRecap, readLastSeenAt, writeLastSeenAt } from "@/lib/client/queueResumeRecap";
import { taskDescription } from "@/lib/client/taskDescription";
import { useTaskQueue } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import Link from "next/link";
import React, { useEffect, useMemo, useState } from "react";

type RelatedObject = { kind: string; id: string } | null;
type TaskDestination = "tasks" | "production" | "assets";

const TASK_DESTINATION_BY_KIND: Readonly<Record<string, Exclude<TaskDestination, "tasks">>> = {
  asset: "assets",
  derived_asset: "assets",
  script_episode: "production",
  storyboard: "production",
  video_track: "production",
};

function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/** Maps only known project object kinds to existing project pages. */
export function resolveTaskHref(
  projectId: string,
  relatedObject: RelatedObject,
  payload?: Record<string, unknown>,
): string {
  if (relatedObject?.kind === "video_track") {
    const scriptEpisodeId =
      typeof payload?.scriptEpisodeId === "string" ? payload.scriptEpisodeId : null;
    if (scriptEpisodeId) {
      const query = new URLSearchParams({
        scriptEpisodeId,
        focus: `videoTrack:${relatedObject.id}`,
      });
      return `/p/${encodeURIComponent(projectId)}/production?${query.toString()}`;
    }
  }
  const destination: TaskDestination =
    (relatedObject && TASK_DESTINATION_BY_KIND[relatedObject.kind]) ?? "tasks";
  return `/p/${encodeURIComponent(projectId)}/${destination}`;
}

export function ResumeRecapBanner({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { tasks } = useTaskQueue(projectId);
  const [seen, setSeen] = useState<{ projectId: string; lastSeenAt: number | null } | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const stored = readLastSeenAt(projectId);
    if (stored === null) {
      const now = Date.now();
      writeLastSeenAt(projectId, now);
      setSeen({ projectId, lastSeenAt: null });
      return;
    }
    setSeen({ projectId, lastSeenAt: stored });
  }, [projectId]);

  const lastSeenAt = seen?.projectId === projectId ? seen.lastSeenAt : undefined;
  const recap = useMemo(
    () => (lastSeenAt === undefined ? { items: [], overflow: 0 } : computeRecap(tasks, lastSeenAt)),
    [lastSeenAt, tasks],
  );

  if (lastSeenAt === undefined || recap.items.length === 0) return null;

  const dismiss = () => {
    const now = Date.now();
    writeLastSeenAt(projectId, now);
    setSeen({ projectId, lastSeenAt: now });
    setExpanded(false);
  };

  // Collapsed by default when there is more than one item, so the banner
  // shows just the most recent completion instead of pushing content down.
  const hasMultiple = recap.items.length > 1;
  const visibleItems = expanded || !hasMultiple ? recap.items : recap.items.slice(0, 1);
  const hiddenCount = recap.items.length - visibleItems.length;

  return (
    <aside
      aria-label={t.queueTitle}
      className="panel border-accent/40 bg-accent/10 p-3 text-sm shadow-lg"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium text-white">
          {interpolate(t.resumeRecapMessage, { count: recap.items.length + recap.overflow })}
        </p>
        <button
          type="button"
          className="-m-1 shrink-0 rounded p-1 text-lg leading-none text-zinc-400 hover:bg-white/10 hover:text-white"
          aria-label={t.resumeRecapDismiss}
          title={t.resumeRecapDismiss}
          onClick={dismiss}
        >
          ×
        </button>
      </div>

      <ul className="mt-2 space-y-1.5">
        {visibleItems.map((task) => (
          <li key={task.id}>
            <Link
              href={resolveTaskHref(projectId, task.relatedObject, task.payload)}
              className="flex items-center gap-2 rounded-md px-2 py-1.5 text-zinc-300 hover:bg-white/10 hover:text-white"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-zinc-200">
                  {taskDescription(t, task) ||
                    (t as Record<string, string>)[`taskType_${task.type}`] ||
                    task.type}
                </span>
                <span className="block truncate font-mono text-[10px] text-zinc-500">
                  {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                </span>
              </span>
              <StateChip state={task.state} error={task.failureReason} />
              <span className="shrink-0 text-xs text-accent">{t.resumeRecapView}</span>
            </Link>
          </li>
        ))}
      </ul>

      {hasMultiple && (
        <button
          type="button"
          className="mt-1.5 text-xs text-accent hover:underline"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? t.resumeRecapCollapse
            : interpolate(t.resumeRecapExpand, { count: hiddenCount })}
        </button>
      )}

      {expanded && recap.overflow > 0 && (
        <p className="mt-2 text-xs text-zinc-400">
          {interpolate(t.resumeRecapOverflow, { count: recap.overflow })}
        </p>
      )}
    </aside>
  );
}
