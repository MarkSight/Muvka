"use client";

import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { useI18n } from "@/lib/i18n/provider";
import { AlertTriangle, Check } from "lucide-react";
import { useMemo } from "react";
import { partitionCandidates, shouldRenderCandidateStrip } from "./mediaCandidateStripModel";

export interface MediaCandidate {
  prompt?: string | null;
  model?: string | null;
  remoteModel?: string | null;
  remoteProviderId?: string | null;
  generationSnapshotRef?: string | null;
  id: string;
  targetKind?: string;
  targetId?: string;
  mediaKind?: MediaKind;
  filePath: string | null;
  state: string;
  errorReason?: string | null;
  selected?: boolean;
  createdAt?: number;
}

/** Fixed thumbnail widths so candidates stay compact regardless of host width. */
const SIZES: Record<"sm" | "md", number> = { sm: 72, md: 104 };

/**
 * A horizontally scrolling row of generated candidates. Thumbnails are a fixed
 * size (so they never balloon to fill a wide panel) and selection is shown as a
 * ring + check badge on the thumbnail itself. Audio has no useful thumbnail, so
 * it falls back to a stacked list of full-width players.
 *
 * Failed candidates get no tile at all (D-007). A track that burned a dozen
 * attempts used to render a dozen empty frames; they collapse into one line.
 */
export function MediaCandidateStrip({
  projectId,
  candidates,
  kind,
  ratio,
  onSelect,
  onPreview,
  className = "",
  size = "md",
  onBackfillEntry,
}: {
  projectId: string;
  candidates: MediaCandidate[];
  kind: MediaKind;
  ratio: string;
  onSelect: (candidateId: string) => void;
  onPreview?: (candidate: MediaCandidate) => void;
  className?: string;
  /** Thumbnail size. "sm" for dense production lists, "md" (default) elsewhere. */
  size?: "sm" | "md";
  onBackfillEntry?: () => void;
}) {
  const { t } = useI18n();
  const { visible, failedCount, failureReason } = useMemo(
    () => partitionCandidates(candidates),
    [candidates],
  );
  // A lone image/video candidate is already shown by the host's main preview, so
  // the comparison strip adds nothing — only show it once there's a real choice.
  // Audio is the exception: it has no main preview, so its single player stays.
  if (
    !shouldRenderCandidateStrip({
      visibleCount: visible.length,
      failedCount,
      isAudio: kind === "audio",
      hasBackfillEntry: !!onBackfillEntry,
    })
  )
    return null;
  const failureNotice = failedCount > 0 && (
    <div
      data-testid="candidate-failure-summary"
      className="flex items-center gap-1.5 rounded-md border border-red-500/40 bg-red-950/25 px-2 py-1 text-[11px] text-red-300"
      title={failureReason ?? undefined}
    >
      <AlertTriangle size={12} />
      {`${failedCount} ${t.candidatesFailed}`}
    </div>
  );

  return (
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center gap-2">
        <span className="text-[11px] uppercase tracking-wide text-zinc-500">{t.candidates}</span>
        <span className="text-[11px] text-zinc-600">{visible.length}</span>
        {onBackfillEntry && (
          <button
            type="button"
            className="btn-ghost ml-auto px-2 py-0.5 text-[11px]"
            onClick={onBackfillEntry}
          >
            {t.backfillCandidate}
          </button>
        )}
      </div>
      {failureNotice}
      {kind === "audio" ? (
        <div className="space-y-1.5">
          {visible.map((candidate) => {
            const selectable = candidate.state === "succeeded" && !!candidate.filePath;
            return (
              <div key={candidate.id} className="flex items-center gap-2">
                <StateDot state={candidate.state} />
                <MediaPreview
                  projectId={projectId}
                  src={candidate.filePath}
                  kind="audio"
                  ratio={ratio}
                  state={candidate.state}
                  className="min-w-0 flex-1"
                />
                {candidate.selected ? (
                  <span className="chip shrink-0 bg-emerald-900 text-emerald-300">
                    <Check size={11} />
                    {t.selected}
                  </span>
                ) : (
                  selectable && (
                    <button
                      type="button"
                      className="btn-ghost shrink-0 px-2 py-0.5 text-xs"
                      onClick={() => onSelect(candidate.id)}
                    >
                      {t.useCandidate}
                    </button>
                  )
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {visible.map((candidate) => {
            const selectable = candidate.state === "succeeded" && !!candidate.filePath;
            return (
              <div key={candidate.id} className="shrink-0" style={{ width: SIZES[size] }}>
                <div
                  className={`relative overflow-hidden rounded-md border ${
                    candidate.selected
                      ? "border-emerald-500/80 ring-1 ring-emerald-500/40"
                      : "border-edge"
                  }`}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={candidate.filePath}
                    kind={kind}
                    ratio={ratio}
                    viewport="square"
                    state={candidate.state}
                    className="w-full rounded-none border-0"
                    onClick={
                      candidate.filePath && onPreview ? () => onPreview(candidate) : undefined
                    }
                  />
                  <span className="absolute left-1 top-1">
                    <StateDot state={candidate.state} />
                  </span>
                  {candidate.selected && (
                    <span className="absolute right-1 top-1 flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500 text-white">
                      <Check size={11} />
                    </span>
                  )}
                </div>
                {selectable && !candidate.selected && (
                  <button
                    type="button"
                    className="btn-ghost mt-1 w-full justify-center px-1 py-0.5 text-[11px]"
                    onClick={() => onSelect(candidate.id)}
                  >
                    {t.useCandidate}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function StateDot({ state }: { state: string }) {
  const colors: Record<string, string> = {
    idle: "bg-zinc-500",
    queued: "bg-amber-400",
    generating: "bg-blue-400",
    succeeded: "bg-emerald-400",
    failed: "bg-red-400",
    cancelled: "bg-zinc-600",
    remote_pending: "bg-cyan-400",
    abandoned_pending: "bg-violet-400",
    expired: "bg-zinc-500",
    ignored: "bg-zinc-500",
  };
  return (
    <span
      className={`block h-2 w-2 shrink-0 rounded-full ring-1 ring-black/40 ${colors[state] ?? colors.idle}`}
    />
  );
}
