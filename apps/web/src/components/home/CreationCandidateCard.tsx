"use client";

/**
 * Creation candidate card (首页会话式生成与项目选择 D-006/D-025/D-013,
 * T-E06-F07-037).
 *
 * One candidate output of a generation request:
 *   - ready with a stored media version: renders <img>, <video> or <audio>
 *     served through the authorized media-versions API (D-011). Videos are
 *     paused by default with preload=metadata, and at most one plays at a time.
 *   - ready without a version yet: placeholder frame explaining that media is
 *     being wired (materializing).
 *   - failed/quarantined/deleted: the error reason is rendered (D-013 可解释).
 *   - lateResult / native-audio badges per D-025.
 *
 * Next-step actions render only when the parent provided the callback
 * (an absent capability is never a dead button) and are disabled with a
 * reason when the candidate's capability gate says so
 * (`creationTimelineModel.nextActionsForOutput`).
 */

import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useMemo, useRef } from "react";
import {
  Archive,
  Copy,
  Download,
  Film,
  Image as ImageIcon,
  Music,
  RefreshCw,
  Scissors,
  Sparkles,
} from "lucide-react";
import type {
  TimelineActionKind,
  TimelineOutputView,
  TimelineRequestView,
} from "./creationTimelineModel";
import { timelineCandidateStateKey } from "./creationTimelineModel";
import { formatMediaExtent } from "./mediaVersionFormat";

/** Module-level reference to the currently playing <video>, so only one
 * candidate video plays at a time (D-011). */
let currentlyPlayingVideo: HTMLVideoElement | null = null;

/** i18n lookup with raw-key fallback for unknown server states (D-013). */
export function translateTimelineKey(t: Dict, key: string): string {
  return (t as unknown as Record<string, string | undefined>)[key] ?? key;
}

export interface TimelineActionCallbacks {
  onDownload?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onUseAsReference?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onVariant?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onExtend?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onRegenerate?: (output: TimelineOutputView, request: TimelineRequestView) => void;
  onArchive?: (output: TimelineOutputView, request: TimelineRequestView) => void;
}

export interface CreationCandidateCardProps extends TimelineActionCallbacks {
  request: TimelineRequestView;
  output: TimelineOutputView;
}

interface ActionDef {
  kind: TimelineActionKind;
  labelKey: string;
}

const ACTION_DEFS: readonly (ActionDef & { run: keyof TimelineActionCallbacks })[] = [
  { kind: "download", labelKey: "creationTimelineActionDownload", run: "onDownload" },
  {
    kind: "use_reference",
    labelKey: "creationTimelineActionUseReference",
    run: "onUseAsReference",
  },
  { kind: "variant", labelKey: "creationTimelineActionVariant", run: "onVariant" },
  { kind: "extend", labelKey: "creationTimelineActionExtend", run: "onExtend" },
  { kind: "regenerate", labelKey: "creationTimelineActionRegenerate", run: "onRegenerate" },
  { kind: "archive", labelKey: "creationTimelineActionArchive", run: "onArchive" },
];

function KindIcon({ mediaKind }: { mediaKind: string }) {
  if (mediaKind === "video") return <Film size={18} aria-hidden="true" />;
  if (mediaKind === "audio") return <Music size={18} aria-hidden="true" />;
  return <ImageIcon size={18} aria-hidden="true" />;
}

function ActionIcon({ kind }: { kind: TimelineActionKind }) {
  switch (kind) {
    case "download":
      return <Download size={13} aria-hidden="true" />;
    case "use_reference":
      return <Copy size={13} aria-hidden="true" />;
    case "variant":
      return <Sparkles size={13} aria-hidden="true" />;
    case "extend":
      return <Scissors size={13} aria-hidden="true" />;
    case "regenerate":
      return <RefreshCw size={13} aria-hidden="true" />;
    case "archive":
      return <Archive size={13} aria-hidden="true" />;
  }
}

/** Build the authorized media URL for a media version ID. */
function mediaVersionUrl(mediaVersionId: string): string {
  return `/api/media-versions/${encodeURIComponent(mediaVersionId)}`;
}

export function CreationCandidateCard(props: CreationCandidateCardProps) {
  const { t } = useI18n();
  const { output, request } = props;
  const ready = output.state === "ready";
  const hasVersion =
    typeof output.mediaVersionId === "string" && output.mediaVersionId !== "";
  const canShowMedia = ready && hasVersion;
  const failed =
    output.state === "failed" || output.state === "quarantined" || output.state === "deleted";

  const mediaKind = output.mediaKind ?? request.modality;
  const extent = formatMediaExtent({
    mediaKind,
    durationMs: output.durationMs,
    width: output.width,
    height: output.height,
  });

  const actionsByKind = useMemo(
    () => new Map(output.actions.map((a) => [a.kind, a])),
    [output.actions],
  );

  // Single-play: track the currently playing video across all cards.
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const handleVideoPlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (currentlyPlayingVideo && currentlyPlayingVideo !== video) {
      currentlyPlayingVideo.pause();
    }
    currentlyPlayingVideo = video;
  }, []);

  const handleVideoPause = useCallback(() => {
    if (currentlyPlayingVideo === videoRef.current) {
      currentlyPlayingVideo = null;
    }
  }, []);

  const mediaUrl = canShowMedia ? mediaVersionUrl(output.mediaVersionId!) : null;

  return (
    <li
      className="creation-candidate-card"
      data-candidate-state={output.state}
      data-candidate-id={output.id}
    >
      <span className="creation-candidate-state">
        {translateTimelineKey(t, timelineCandidateStateKey(output.state))}
        {output.lateResult && (
          <span className="creation-timeline-badge" data-badge="late-result">
            {t.creationTimelineLateResult}
          </span>
        )}
        {output.hasNativeAudio && (
          <span className="creation-timeline-badge" data-badge="native-audio">
            {t.creationTimelineNativeAudio}
          </span>
        )}
      </span>

      {canShowMedia ? (
        /* D-011: actual media preview with safe playback controls. */
        <span
          className="creation-candidate-frame"
          data-candidate-frame="true"
          data-candidate-has-media="true"
        >
          {mediaKind === "image" && mediaUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={mediaUrl}
              alt={`${mediaKind} #${output.ordinal + 1}`}
              className="creation-candidate-media"
              loading="lazy"
              decoding="async"
            />
          )}
          {mediaKind === "video" && mediaUrl && (
            // biome-ignore lint/a11y/useMediaCaption: generated video has no captions
            <video
              ref={videoRef}
              src={mediaUrl}
              className="creation-candidate-media"
              preload="metadata"
              muted
              playsInline
              controls
              onPlay={handleVideoPlay}
              onPause={handleVideoPause}
              onEnded={handleVideoPause}
            />
          )}
          {mediaKind === "audio" && mediaUrl && (
            // biome-ignore lint/a11y/useMediaCaption: generated audio has no captions
            <audio
              src={mediaUrl}
              className="creation-candidate-media"
              controls
              preload="metadata"
            />
          )}
          <span className="creation-candidate-media-meta">
            {mediaKind}
            {extent ? ` · ${extent}` : ""}
            {` · #${output.ordinal + 1}`}
          </span>
        </span>
      ) : (
        /* Placeholder: no media element — icon + metadata + state note. */
        <span
          className="creation-candidate-frame"
          data-candidate-frame="true"
          data-candidate-has-media="false"
        >
          <KindIcon mediaKind={mediaKind} />
          <span className="break-words text-xs">
            {mediaKind}
            {extent ? ` · ${extent}` : ""}
            {` · #${output.ordinal + 1}`}
          </span>
          {ready && !hasVersion && (
            <span className="creation-timeline-note break-words" data-media-pending-note="true">
              {t.creationTimelineMediaPendingNote}
            </span>
          )}
          {failed && output.errorReason && (
            <span
              className="creation-candidate-error break-words text-red-300"
              data-candidate-error="true"
              role="alert"
            >
              {output.errorReason}
            </span>
          )}
        </span>
      )}

      <span className="creation-candidate-actions">
        {ACTION_DEFS.map((def) => {
          const callback = props[def.run] as
            | ((output: TimelineOutputView, request: TimelineRequestView) => void)
            | undefined;
          if (!callback) return null;
          const action = actionsByKind.get(def.kind);
          if (!action) return null;
          const reason = action.disabledReasonKey
            ? translateTimelineKey(t, action.disabledReasonKey)
            : null;
          return (
            <button
              key={def.kind}
              type="button"
              className="creation-candidate-action"
              data-candidate-action={def.kind}
              disabled={!action.enabled}
              title={reason ?? undefined}
              aria-disabled={action.enabled ? undefined : "true"}
              onClick={() => {
                if (action.enabled) callback(output, request);
              }}
            >
              <ActionIcon kind={def.kind} />
              {translateTimelineKey(t, def.labelKey)}
            </button>
          );
        })}
      </span>
    </li>
  );
}
