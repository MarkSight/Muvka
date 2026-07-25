"use client";

import type { ProjectChange } from "@markartland/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { invalidateProjectChanges } from "./projectChangeInvalidation";

export function ProjectChangeSubscriber({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();

  useEffect(() => {
    let pendingChanges: ProjectChange[] = [];
    let flushScheduled = false;

    const flush = () => {
      flushScheduled = false;
      if (pendingChanges.length === 0) return;
      const batch = pendingChanges;
      pendingChanges = [];
      invalidateProjectChanges(queryClient, projectId, batch);
    };

    const source = new EventSource(`/api/projects/${projectId}/changes/stream`);
    source.addEventListener("project_changes", (event) => {
      const changes = parseProjectChanges(event);
      if (!changes) return;
      pendingChanges.push(...changes);
      // Microtask debounce: coalesce rapid-fire events into one invalidation.
      if (!flushScheduled) {
        flushScheduled = true;
        queueMicrotask(flush);
      }
    });
    source.onerror = () => {
      invalidateProjectChanges(queryClient, projectId, [{ domain: "tasks", projectId }]);
    };
    return () => source.close();
  }, [projectId, queryClient]);

  return null;
}

function parseProjectChanges(event: Event): ProjectChange[] | null {
  if (!(event instanceof MessageEvent) || typeof event.data !== "string") return null;
  try {
    const parsed = JSON.parse(event.data) as { changes?: unknown };
    if (!Array.isArray(parsed.changes)) return null;
    return parsed.changes.filter((change): change is ProjectChange => isProjectChange(change));
  } catch {
    return null;
  }
}

function isProjectChange(value: unknown): value is ProjectChange {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ProjectChange>;
  return typeof item.domain === "string" && typeof item.projectId === "string";
}
