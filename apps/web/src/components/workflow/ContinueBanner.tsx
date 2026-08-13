"use client";

import { useI18n } from "@/lib/i18n/provider";
import type { WorkflowAnchor } from "@markartland/shared";
import { ArrowRight, RotateCcw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useConfirmWorkflowAction } from "./confirmationDescriptor";
import { useWorkflowAnchor } from "./useWorkflowAnchor";

export function ContinueBanner({
  projectId,
  entryStageId = "novel",
}: { projectId: string; entryStageId?: string }) {
  const { t } = useI18n();
  const router = useRouter();
  const { anchor, anchorTargetExists, anchorDescription, isLoading, clearAnchor } =
    useWorkflowAnchor(projectId);
  const { confirm, dialog } = useConfirmWorkflowAction();
  if (isLoading || !anchor) return null;

  const continueHref = anchorHref(projectId, anchor);
  const removed = anchorTargetExists === false;
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent/30 bg-accent/10 px-4 py-3">
      <div className="flex min-w-0 items-start gap-3">
        <RotateCcw className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
        <div className="min-w-0">
          <p className="text-sm font-medium text-white">
            {removed ? t.workflowContinueRemoved : t.workflowContinueTitle}
          </p>
          {!removed && (
            <p className="truncate text-xs text-zinc-400">
              {anchorDescription ?? `${anchor.objectKind} · ${anchor.objectId}`}
            </p>
          )}
        </div>
      </div>
      <div className="flex items-center gap-2">
        {!removed && (
          <button
            type="button"
            className="btn-ghost whitespace-nowrap px-2 py-1 text-xs"
            onClick={() =>
              void (async () => {
                if (
                  await confirm({
                    titleKey: "workflowGuideClearAnchorTitle",
                    messageKey: "workflowGuideClearAnchorMessage",
                    confirmLabelKey: "workflowGuideClearAnchorConfirm",
                    destructive: false,
                  })
                )
                  clearAnchor();
              })()
            }
          >
            {t.workflowGuideBannerDismiss}
          </button>
        )}
        <button
          type="button"
          className="btn inline-flex items-center gap-1.5 whitespace-nowrap text-xs"
          onClick={() => router.push(removed ? `/p/${projectId}/${entryStageId}` : continueHref)}
        >
          {removed ? t.workflowBackToProject : t.workflowContinueAction}
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      {dialog}
    </div>
  );
}

export function anchorHref(projectId: string, anchor: WorkflowAnchor): string {
  const params = new URLSearchParams({ objectId: anchor.objectId, objectKind: anchor.objectKind });
  if (anchor.episodeId) params.set("episodeId", anchor.episodeId);
  if (anchor.subTab) params.set("subTab", anchor.subTab);
  return `/p/${encodeURIComponent(projectId)}/${anchor.stageId}?${params.toString()}`;
}
