"use client";

import { StateChip } from "@/components/StateChip";
import { computeRecap, readLastSeenAt, writeLastSeenAt } from "@/lib/client/queueResumeRecap";
import { taskDescription } from "@/lib/client/taskDescription";
import { taskNavigationPath } from "@/lib/client/taskNavigation";
import { useTaskQueue } from "@/lib/client/taskQueueStore";
import { useI18n } from "@/lib/i18n/provider";
import Link from "next/link";
import React, { useEffect, useMemo, useState } from "react";

type RelatedObject = { kind: string; id: string } | null;
function interpolate(template: string, values: Record<string, number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? `{${key}}`));
}

/** Maps only known project object kinds to existing project pages. */
export function resolveTaskHref(
  projectId: string,
  relatedObject: RelatedObject,
  payload?: Record<string, unknown>,
): string {
  return (
    taskNavigationPath(projectId, relatedObject, payload) ??
    `/p/${encodeURIComponent(projectId)}/tasks`
  );
}

export function ResumeRecapBanner({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const { tasks } = useTaskQueue(projectId);
  const [seen, setSeen] = useState<{ projectId: string; lastSeenAt: number | null } | null>(null);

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
  };

  // All recap items render directly — messages never fold behind expand
  // toggles; computeRecap already caps the list.
  return (
    <aside
      aria-label={t.queueTitle}
      className="panel border-accent bg-accent-soft p-3 text-sm shadow-menu"
    >
      <div className="flex items-start justify-between gap-3">
        <p className="font-medium text-fg-heading">
          {interpolate(t.resumeRecapMessage, { count: recap.items.length + recap.overflow })}
        </p>
        <button
          type="button"
          className="-m-1 shrink-0 rounded-full p-1 text-lg leading-none text-fg-muted hover:bg-accent-soft hover:text-fg-heading"
          aria-label={t.resumeRecapDismiss}
          title={t.resumeRecapDismiss}
          onClick={dismiss}
        >
          ×
        </button>
      </div>

      <ul className="mt-2 space-y-1.5">
        {recap.items.map((task) => (
          <li key={task.id}>
            <Link
              href={resolveTaskHref(projectId, task.relatedObject, task.payload)}
              className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-fg hover:bg-accent-soft hover:text-fg-heading"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-fg">
                  {taskDescription(t, task) ||
                    (t as Record<string, string>)[`taskType_${task.type}`] ||
                    task.type}
                </span>
                <span className="block truncate font-mono text-10 text-fg-subtle">
                  {(t as Record<string, string>)[`taskType_${task.type}`] ?? task.type}
                </span>
              </span>
              <StateChip state={task.state} error={task.failureReason} />
              <span className="shrink-0 text-xs text-accent-fg">{t.resumeRecapView}</span>
            </Link>
          </li>
        ))}
      </ul>

      {recap.overflow > 0 && (
        <p className="mt-2 text-xs text-fg-muted">
          {interpolate(t.resumeRecapOverflow, { count: recap.overflow })}
        </p>
      )}
    </aside>
  );
}
