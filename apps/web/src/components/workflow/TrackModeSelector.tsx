"use client";

import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowTrackMode } from "@markartland/shared";
import { useConfirmWorkflowAction } from "./confirmationDescriptor";
import { useWorkflowAnchor } from "./useWorkflowAnchor";

export function TrackModeSelector({
  projectId,
  episodeId,
  hasPendingStoryboardTodo,
  pendingCount = 0,
}: {
  projectId: string;
  episodeId: string;
  hasPendingStoryboardTodo: boolean;
  pendingCount?: number;
}) {
  const { t } = useI18n();
  const { trackModeByEpisode, setTrackMode, isSaving } = useWorkflowAnchor(projectId);
  const { confirm, dialog } = useConfirmWorkflowAction();
  const current: WorkflowTrackMode = trackModeByEpisode[episodeId] ?? "full";

  const change = async (next: WorkflowTrackMode) => {
    if (next === current) return;
    if (next === "fast" && hasPendingStoryboardTodo) {
      const accepted = await confirm({
        titleKey: "workflowTrackFastConfirmTitle",
        messageKey: "workflowTrackFastConfirmMessage",
        messageParams: { count: pendingCount },
        confirmLabelKey: "workflowTrackFastConfirmAction",
        destructive: false,
      });
      if (!accepted) return;
    }
    setTrackMode(episodeId, next);
  };

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 whitespace-nowrap"
      data-testid="track-mode-selector"
    >
      <span className="text-11 uppercase tracking-wider text-fg-subtle">
        {t.workflowGuideTrackModeTitle}
      </span>
      <div className="flex gap-1" role="radiogroup" aria-label={t.workflowGuideTrackModeTitle}>
        {(["full", "fast"] as const).map((mode) => (
          <label
            key={mode}
            className={`flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border px-2 py-1 text-xs ${current === mode ? "border-accent bg-accent-soft text-fg-heading" : "border-line text-fg-subtle hover:text-fg"}`}
          >
            <input
              type="radio"
              name={`workflow-track-mode-${episodeId}`}
              value={mode}
              checked={current === mode}
              disabled={isSaving}
              onChange={() => void change(mode)}
              className="accent-accent"
            />
            {mode === "full" ? t.workflowTrackFull : t.workflowTrackFast}
          </label>
        ))}
      </div>
      {dialog}
    </div>
  );
}
