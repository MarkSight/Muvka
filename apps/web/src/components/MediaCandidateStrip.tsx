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
      className="flex items-center gap-1.5 rounded-lg border border-status-danger-border bg-status-danger-soft px-2 py-1 text-11 text-status-danger-fg"
      title={failureReason ?? undefined}
    >
      <AlertTriangle size={12} aria-hidden="true" />
      {`${failedCount} ${t.candidatesFailed}`}
    </div>
  );

  return (
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center gap-2">
        <span className="text-11 uppercase tracking-wide text-fg-subtle">{t.candidates}</span>
        <span className="text-11 tabular-nums text-fg-subtle">{visible.length}</span>
        {onBackfillEntry && (
          <button
            type="button"
            className="btn-ghost ml-auto px-2 py-0.5 text-11"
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
                  <span className="chip shrink-0 bg-status-success-soft text-status-success-fg">
                    <Check size={11} aria-hidden="true" />
                    {t.selected}
                  </span>
                ) : (
                  selectable && (
                    <button
                      type="button"
                      className="btn-ghost shrink-0 px-2 py-0.5 text-13"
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
                {/* §7.3 F1: a 1:1 comparison viewport with the inner radius,
                    wrapped in the selection ring (§5.7). */}
                <div
                  className={`relative overflow-hidden rounded-lg border-2 ${
                    candidate.selected ? "border-accent" : "border-transparent"
                  }`}
                >
                  <MediaPreview
                    projectId={projectId}
                    src={candidate.filePath}
                    kind={kind}
                    ratio={ratio}
                    viewport="square"
                    frame="compact"
                    state={candidate.state}
                    selected={candidate.selected}
                    className="w-full rounded-none border-0"
                    onClick={
                      candidate.filePath && onPreview ? () => onPreview(candidate) : undefined
                    }
                  />
                  <span className="absolute left-1 top-1">
                    <StateDot state={candidate.state} />
                  </span>
                </div>
                {selectable && !candidate.selected && (
                  <button
                    type="button"
                    className="btn-ghost mt-1 w-full justify-center px-1 py-0.5 text-11"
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

/**
 * §2.4/D-006 status dot: five states plus the two neutral ones (`cancelled`,
 * `stale`) and the registry's own transient states. Colour alone never carries
 * the meaning — the label next to it (or the candidate's own status text)
 * does — but the token choice is pinned here so no raw palette class survives.
 */
const STATE_DOT_CLASS: Record<string, string> = {
  idle: "bg-fg-subtle",
  queued: "bg-fg-subtle",
  generating: "bg-status-running",
  remote_pending: "bg-status-running",
  abandoned_pending: "bg-status-running",
  succeeded: "bg-status-success",
  failed: "bg-status-danger",
  cancelled: "bg-fg-subtle",
  expired: "bg-fg-subtle",
  stale: "bg-fg-subtle",
  ignored: "bg-fg-subtle",
};

function StateDot({ state }: { state: string }) {
  return (
    <span
      className={`block h-2 w-2 shrink-0 rounded-full ring-1 ring-media-scrim ${
        STATE_DOT_CLASS[state] ?? STATE_DOT_CLASS.idle
      }`}
    />
  );
}
