"use client";

import { api } from "@/lib/api";
import {
  type TaskLike,
  isCreativeDocumentTaskActive,
  latestCreativeDocumentFailure,
  taskButtonState,
} from "@/lib/client/taskButtons";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";

export type CreativeDocumentTarget =
  | "skeleton"
  | "strategy"
  | "episode_script"
  | "shooting_plan"
  | "storyboard_table"
  | "derived_assets";

export function CreativeDocumentGenerateButton({
  projectId,
  target,
  episodeId,
  label,
}: {
  projectId: string;
  target: CreativeDocumentTarget;
  episodeId?: string;
  label?: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const tasks = useQuery({
    queryKey: ["tasks", projectId],
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: (query) =>
      (query.state.data?.tasks ?? []).some(
        (task) => task.state === "pending" || task.state === "running",
      )
        ? 1500
        : false,
  });
  const submit = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/creative-documents/generate`, {
        method: "POST",
        json: { target, ...(episodeId ? { episodeId } : {}) },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["tasks", projectId] });
    },
  });
  const taskRows = tasks.data?.tasks ?? [];
  const active = isCreativeDocumentTaskActive(taskRows, target, episodeId);
  const state = taskButtonState({
    label: label ?? t.generateCurrentContent,
    activeLabel: t.generating,
    submittingLabel: t.generating,
    active,
    submitting: submit.isPending,
  });
  const taskFailure = latestCreativeDocumentFailure(taskRows, target, episodeId);
  const submitError = submit.error instanceof Error ? submit.error.message : null;
  const error = active ? null : (friendlySubmissionError(submitError, t) ?? taskFailure);

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className="btn"
        disabled={state.disabled}
        onClick={() => submit.mutate()}
      >
        {state.busy && <Loader2 size={13} className="animate-spin" />}
        {state.label}
      </button>
      {error && <p className="max-w-xl text-xs text-status-danger-fg">{error}</p>}
    </div>
  );
}

function friendlySubmissionError(
  error: string | null,
  t: ReturnType<typeof useI18n>["t"],
): string | null {
  if (!error) return null;
  if (error === "content_exists") return t.contentAlreadyExists;
  // Brief-sourced scenarios have no previous step to complete — the fix is to
  // write the project brief, so it gets its own message.
  if (error === "project_brief_required") return t.projectBriefRequired;
  if (
    [
      "chapter_events_required",
      "story_skeleton_required",
      "adaptation_strategy_required",
      "episode_script_required",
      "shooting_plan_required",
      "episode_assets_required",
    ].includes(error)
  ) {
    return t.completePreviousStep;
  }
  return error;
}
