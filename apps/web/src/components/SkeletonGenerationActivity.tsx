"use client";

import type { GenerationLive } from "@/lib/generationStreamLive";
import { useI18n } from "@/lib/i18n/provider";
import { Loader2 } from "lucide-react";

/** 骨架生成的当前实际阶段与模型推理；正文预览在工作区，推理不写入骨架文档。 */
export function SkeletonGenerationActivity({
  live,
  active,
  compact = false,
}: { live: GenerationLive; active: boolean; compact?: boolean }) {
  const { t } = useI18n();
  const { stage } = live;
  const phase = stage.kind.endsWith("_notes")
    ? t.skeletonLiveNotes
    : stage.kind.endsWith("_merge")
      ? t.skeletonLiveMerge
      : stage.kind === "plan_structure"
        ? t.skeletonLiveStructure
        : stage.kind === "source"
          ? t.skeletonLiveSource
          : stage.kind.startsWith("plan")
            ? t.skeletonLivePlan
            : stage.kind.startsWith("overview")
              ? t.skeletonLiveOverview
              : t.skeletonLiveEpisodes
                  .replace("{first}", String(stage.episodes?.[0] ?? ""))
                  .replace("{last}", String(stage.episodes?.at(-1) ?? ""));
  const state =
    stage.state === "retrying"
      ? t.skeletonRetryWaiting
      : stage.state === "splitting"
        ? t.skeletonRetryContext
        : stage.state === "reading"
          ? t.skeletonLiveReading
          : stage.state === "saving"
            ? t.skeletonLiveSaving
            : stage.state === "writing"
              ? t.generating
              : t.thinking;
  return (
    <section aria-label={phase} className={compact ? "space-y-2" : "panel space-y-3 p-4"}>
      {active && (
        <output
          aria-live="polite"
          className="flex flex-wrap items-center gap-2 text-13 text-fg-muted"
        >
          <Loader2 size={13} className="animate-spin" />
          <span>{phase}</span>
          <span className="tabular-nums text-fg-subtle">
            {t.skeletonGenerationProgress
              .replace("{saved}", String(stage.saved ?? Math.max(0, stage.position - 1)))
              .replace("{total}", String(stage.total))}
          </span>
          <span className="text-fg-subtle">{state}</span>
          {stage.attempt !== undefined && stage.attempt > 1 && (
            <span>{t.skeletonAttempt.replace("{count}", String(stage.attempt))}</span>
          )}
          {stage.attempt !== undefined && stage.attempt > 1 && (
            <span>{t.skeletonRetryCount.replace("{count}", String(stage.attempt - 1))}</span>
          )}
          {stage.retryReason && (
            <span>
              {stage.retryReason === "context_limit"
                ? t.skeletonRetryContext
                : stage.retryReason === "model_unavailable"
                  ? t.skeletonRetryProvider
                  : t.skeletonRetryFailed}
            </span>
          )}
        </output>
      )}
      {!compact && live.reasoning && (
        <section aria-label={t.reasoning} className="space-y-2">
          <h3 className="text-12 font-medium text-fg-muted">{t.reasoning}</h3>
          <div className="max-h-48 overflow-y-auto whitespace-pre-wrap text-12 text-fg-subtle">
            {live.reasoning}
          </div>
        </section>
      )}
      {!compact && active && live.preview && (
        <p className="text-12 text-fg-subtle">{t.skeletonLivePreview}</p>
      )}
    </section>
  );
}
