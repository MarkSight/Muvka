"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowTodoKind, WorkflowTodoResult } from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ListChecks, Loader2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { EmptyState } from "./EmptyState";

const TODO_LABELS: Record<WorkflowTodoKind, string> = {
  chapter_events_missing: "workflowGuideTodoChapterEvents",
  script_episode_storyboards_missing: "workflowGuideTodoEpisodeStoryboards",
  storyboard_image_missing: "workflowGuideTodoStoryboardImages",
  storyboard_generation_failed: "workflowGuideTodoStoryboardFailed",
  video_track_candidate_missing: "workflowGuideTodoTrackCandidates",
  video_track_generation_failed: "workflowGuideTodoTrackFailed",
  script_episodes_missing: "workflowGuideTodoEpisodes",
};

export function WorkflowTodoPanel({
  projectId,
  onClose,
}: { projectId: string; onClose?: () => void }) {
  const { t } = useI18n();
  const router = useRouter();
  const todo = useQuery({
    queryKey: ["workflowTodo", projectId],
    queryFn: () => api<WorkflowTodoResult>(`/api/projects/${projectId}/workflow/todo`),
    staleTime: 15_000,
  });
  const priority: WorkflowTodoKind[] = [
    "storyboard_generation_failed",
    "video_track_generation_failed",
    "chapter_events_missing",
    "script_episodes_missing",
    "script_episode_storyboards_missing",
    "storyboard_image_missing",
    "video_track_candidate_missing",
  ];
  const kinds = [...(todo.data?.kinds ?? [])].sort(
    (a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind),
  );
  const hasItems = kinds.some((item) => item.count > 0);
  const label = (key: string) => (t as Record<string, string>)[key] ?? key;

  return (
    <section className="panel space-y-3 p-4" aria-label={t.workflowTodoTitle}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-medium text-fg-heading">
          <ListChecks className="h-4 w-4 text-accent-fg" />
          {t.workflowTodoTitle}
        </h2>
        {onClose && (
          <button type="button" className="btn-ghost btn-xs" onClick={onClose}>
            {t.cancel}
          </button>
        )}
      </div>
      <p className="text-xs text-fg-subtle">{t.uiTodoPriority}</p>
      {todo.isLoading ? (
        <div className="flex items-center justify-center py-8 text-fg-subtle">
          <Loader2 className="h-4 w-4 animate-spin" />
        </div>
      ) : todo.isError ? (
        <p className="rounded-lg border border-status-warning-border bg-status-warning-soft px-3 py-4 text-sm text-status-warning-fg">
          {t.workflowTodoUnavailable}
        </p>
      ) : todo.data?.stage === "not_started" ? (
        // D-007: an empty project is NOT "all caught up" — offer the
        // create/import entry straight to an actionable form.
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "sparkles",
            titleKey: "workflowGuideStageNotStartedTitle",
            bodyKey: "workflowGuideStageNotStartedBody",
            primaryCta: {
              labelKey: "workflowGuideStageNotStartedEntry",
              href: `/p/${projectId}/novel`,
            },
          }}
        />
      ) : !hasItems ? (
        <EmptyState
          spec={{
            variant: todo.data?.stage === "no_pending" ? "education" : "celebratory",
            iconKey: "check",
            titleKey:
              todo.data?.stage === "no_pending"
                ? "workflowGuideStageNoPendingTitle"
                : "workflowGuideEmptyCelebratoryTitle",
            bodyKey:
              todo.data?.stage === "no_pending"
                ? "workflowGuideStageNoPendingBody"
                : "workflowGuideEmptyCelebratoryBody",
          }}
        />
      ) : (
        <div className="space-y-3">
          {kinds.map((item) =>
            item.count > 0 || item.suppressedByTrackMode ? (
              <div key={item.kind} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-fg-muted">{label(TODO_LABELS[item.kind])}</span>
                  <span className="chip tabular-nums text-fg-muted">{item.count}</span>
                </div>
                {item.suppressedByTrackMode && (
                  <p className="text-11 text-fg-subtle">
                    {label("workflowTodoSuppressed").replace(
                      "{count}",
                      String(item.suppressedCount),
                    )}
                  </p>
                )}
                {item.sample.slice(0, 5).map((sample) => (
                  <button
                    key={sample.id}
                    type="button"
                    className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs text-fg-muted hover:bg-hover-on-panel hover:text-fg"
                    onClick={() => {
                      router.push(sample.route.replace("/p/:projectId/", `/p/${projectId}/`));
                      onClose?.();
                    }}
                  >
                    <span className="truncate">{sample.label ?? sample.id}</span>
                    <ArrowRight className="h-3 w-3 shrink-0" />
                  </button>
                ))}
              </div>
            ) : null,
          )}
        </div>
      )}
    </section>
  );
}
