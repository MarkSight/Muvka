"use client";

/**
 * Creation candidate card (首页会话式生成与项目选择 D-006/D-025/D-013,
 * T-E06-F07-037). F-016/F-017 closure (2026-09-22):
 *   - ready candidates render their stored media through the shared
 *     `MediaPreview` owner (authorized `GET /api/media-versions/[id]` entry,
 *     video `preload="metadata"`, paused by default, one playing video per
 *     timeline through `playbackGroup`) instead of a card-local element;
 *   - next-step actions never vanish silently: an action the capability gate
 *     disables explains the gate, and an action this surface has no callback
 *     for renders disabled with `creationTimelineActionUnavailable`.
 *   - failed/quarantined: the error reason is rendered instead (D-013 可解释).
 *   - lateResult / native-audio badges per D-025.
 */

import { MediaLightbox } from "@/components/MediaLightbox";
import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { GLOBAL_VIDEO_PLAYBACK_GROUP } from "@/components/mediaPlaybackGroup";
import { previewAspect } from "@/components/mediaPreviewLayout";
import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import {
  Archive,
  Copy,
  Download,
  Film,
  Image as ImageIcon,
  Maximize2,
  Music,
  RefreshCw,
  Scissors,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import { GenerationWaveLoader } from "./GenerationWaveLoader";
import { explainGenerationFailure } from "./creationFailureModel";
import type {
  TimelineActionKind,
  TimelineOutputView,
  TimelineRequestView,
} from "./creationTimelineModel";
import { timelineCandidateStateKey } from "./creationTimelineModel";
import {
  formatAspectRatioLabel,
  formatDimensions,
  formatDurationMs,
  frameOrientationRatio,
  mediaRatioForOutput,
} from "./mediaVersionFormat";

/**
 * Single-playback group: at most one candidate video plays at a time. This is
 * `MediaPreview`'s own site-wide default group (2026-09-24) — re-exported
 * under this name so existing imports keep working — not a timeline-scoped
 * one, so a candidate and, say, an expanded lightbox video never play at once.
 */
export const TIMELINE_PLAYBACK_GROUP = GLOBAL_VIDEO_PLAYBACK_GROUP;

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
  onDelete?: (output: TimelineOutputView, request: TimelineRequestView) => void;
}

export interface CreationCandidateCardProps extends TimelineActionCallbacks {
  request: TimelineRequestView;
  output: TimelineOutputView;
}

interface ActionDef {
  kind: TimelineActionKind;
  labelKey: string;
}

// 2026-09-24: the action strip keeps the three actions that belong there —
// download, use as reference, and save to project. Delete has its own corner
// control; variant/extend/regenerate stay real server actions but do not render
// on this surface.
const ACTION_DEFS: readonly (ActionDef & { run: keyof TimelineActionCallbacks })[] = [
  { kind: "download", labelKey: "creationTimelineActionDownload", run: "onDownload" },
  {
    kind: "use_reference",
    labelKey: "creationTimelineActionUseReference",
    run: "onUseAsReference",
  },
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
    case "delete":
      return <Trash2 size={13} aria-hidden="true" />;
  }
}

export function CreationCandidateCard(props: CreationCandidateCardProps) {
  const { t } = useI18n();
  const { output, request } = props;
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const ready = output.state === "ready";
  const failed =
    output.state === "failed" || output.state === "quarantined" || output.state === "deleted";
  // Actively being worked on right now (as opposed to a terminal state) —
  // drives the wave loader in the placeholder frame below.
  const inProgress = output.state === "placeholder" || output.state === "materializing";
  const mediaKind = output.mediaKind ?? request.modality;
  // Unknown/absent kinds degrade to the image frame instead of rendering
  // nothing — the same fallback the picker applies to its role inference.
  const previewKind: MediaKind =
    mediaKind === "video" || mediaKind === "audio" ? mediaKind : "image";
  const hasMedia =
    ready && typeof output.mediaVersionId === "string" && output.mediaVersionId !== "";
  // The authorized media entry (owner-checked GET /api/media-versions/[id]) —
  // one URL owner shared with the shell's download command, never a raw
  // storage path (D-011).
  const mediaUrl =
    hasMedia && output.mediaVersionId ? mediaVersionUrl(output.mediaVersionId) : null;
  // 2026-09-24: the timeline grid crops every candidate into one of two fixed
  // boxes (4:3 landscape / 3:4 portrait) instead of letterboxing at its exact
  // pixel ratio. Stored metadata is frequently absent for local ComfyUI
  // outputs, so the client-observed natural size (reported once the media
  // itself loads) fills the gap. 2026-09-25: before either exists (the whole
  // in-progress window), the recipe's own requested aspect is the only signal
  // available — without it every placeholder defaulted to portrait regardless
  // of what was actually asked for.
  const frameRatio = frameOrientationRatio(
    output.width ?? naturalSize?.width,
    output.height ?? naturalSize?.height,
    request.aspect,
  );
  const lightboxRatio =
    naturalSize && naturalSize.width > 0 && naturalSize.height > 0
      ? `${naturalSize.width}:${naturalSize.height}`
      : mediaRatioForOutput(output, request.aspect);

  const failure = explainGenerationFailure(output.errorReason);
  // 2026-09-25: technical-metadata badges alongside the ready/native-audio
  // ones — same badge chrome, values only (no label prefix), matching the
  // asset picker's existing bare-value convention (formatMediaExtent etc.).
  const aspectLabel = formatAspectRatioLabel(output.width, output.height, request.aspect);
  const resolutionLabel = formatDimensions(output.width, output.height);
  const durationLabel = formatDurationMs(output.durationMs);

  const actionsByKind = useMemo(
    () => new Map(output.actions.map((a) => [a.kind, a])),
    [output.actions],
  );
  const deleteAction = actionsByKind.get("delete");
  const canDelete = Boolean(props.onDelete) && deleteAction?.enabled === true;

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
        {aspectLabel && (
          <span className="creation-timeline-badge" data-badge="aspect-ratio">
            {aspectLabel}
          </span>
        )}
        {resolutionLabel && (
          <span className="creation-timeline-badge" data-badge="resolution">
            {resolutionLabel}
          </span>
        )}
        {durationLabel && (
          <span className="creation-timeline-badge" data-badge="duration">
            {durationLabel}
          </span>
        )}
      </span>

      {/* F-016: the shared MediaPreview owner renders every kind — authorized
          entry, retry/failure handling, metadata-preload video that stays
          paused until the user plays it, and single playback per timeline
          (`playbackGroup`). Anything without a stored version keeps the
          explainable placeholder frame. */}
      <span
        className="creation-candidate-frame"
        data-candidate-frame="true"
        data-candidate-has-media={hasMedia ? "true" : "false"}
        // Pin the placeholder to the same box the eventual media will take
        // (4:3/3:4, via frameOrientationRatio) once generation starts, so the
        // wave loader actually fills a real frame and the card doesn't jump
        // in height when the result arrives.
        style={inProgress ? { aspectRatio: previewAspect(frameRatio) } : undefined}
      >
        {hasMedia && mediaUrl && (
          <MediaPreview
            authorizedSrc
            fit="cover"
            playbackGroup={TIMELINE_PLAYBACK_GROUP}
            src={mediaUrl}
            kind={previewKind}
            ratio={frameRatio}
            state="succeeded"
            alt={output.id}
            className="creation-candidate-media"
            onNaturalSize={(width, height) => setNaturalSize({ width, height })}
          />
        )}
        {hasMedia && mediaUrl && previewKind !== "audio" && (
          <button
            type="button"
            className="creation-candidate-expand"
            aria-label={t.previewLabel}
            title={t.previewLabel}
            onClick={() => setExpanded(true)}
          >
            <Maximize2 size={14} aria-hidden="true" />
          </button>
        )}
        {deleteAction && (
          <button
            type="button"
            className="creation-candidate-delete"
            data-candidate-action="delete"
            data-candidate-action-wired={props.onDelete ? "true" : "false"}
            disabled={!canDelete}
            aria-label={t.creationTimelineActionDelete}
            title={
              !props.onDelete
                ? t.creationTimelineActionUnavailable
                : deleteAction.disabledReasonKey
                  ? translateTimelineKey(t, deleteAction.disabledReasonKey)
                  : t.creationTimelineActionDelete
            }
            onClick={() => setDeletePending(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        )}
        {!hasMedia && (
          <>
            {/* 2026-09-24: an animated wave fill while a candidate is actually
                being worked on — the static icon only communicates "no media
                yet", not "this is in progress right now". */}
            {inProgress ? <GenerationWaveLoader /> : <KindIcon mediaKind={mediaKind} />}
            {ready && (
              <span className="creation-timeline-note break-words" data-media-pending-note="true">
                {t.creationTimelineMediaPendingNote}
              </span>
            )}
            {failed && (
              <span
                className="creation-candidate-error break-words"
                data-candidate-error="true"
                data-failure-category={failure.category}
                role="alert"
              >
                {translateTimelineKey(t, failure.messageKey)}
                {output.errorReason && (
                  <details className="creation-candidate-error-details">
                    <summary>{t.creationFailureDetails}</summary>
                    <code className="break-words">{output.errorReason}</code>
                  </details>
                )}
              </span>
            )}
          </>
        )}
      </span>

      {deletePending && (
        <div className="creation-candidate-delete-confirm">
          <span className="min-w-0 flex-1 text-xs">{t.creationTimelineDeleteConfirm}</span>
          <button
            type="button"
            className="creation-candidate-action"
            data-candidate-action="delete-confirm"
            disabled={!canDelete}
            onClick={() => {
              if (canDelete) props.onDelete?.(output, request);
              setDeletePending(false);
            }}
          >
            {t.creationTimelineDeleteConfirmAction}
          </button>
          <button
            type="button"
            className="creation-candidate-action"
            data-candidate-action="delete-cancel"
            onClick={() => setDeletePending(false)}
          >
            {t.cancel}
          </button>
        </div>
      )}

      <span className="creation-candidate-actions">
        {ACTION_DEFS.map((def) => {
          const callback = props[def.run] as
            | ((output: TimelineOutputView, request: TimelineRequestView) => void)
            | undefined;
          const action = actionsByKind.get(def.kind);
          if (!action) return null;
          // F-017: an action this surface has no callback for stays visible and
          // disabled with an explanation — never a silently missing button that
          // hides unwired business behaviour.
          const reason = !callback
            ? t.creationTimelineActionUnavailable
            : action.disabledReasonKey
              ? translateTimelineKey(t, action.disabledReasonKey)
              : null;
          const enabled = Boolean(callback) && action.enabled;
          return (
            <button
              key={def.kind}
              type="button"
              className="creation-candidate-action"
              data-candidate-action={def.kind}
              data-candidate-action-wired={callback ? "true" : "false"}
              disabled={!enabled}
              title={reason ?? undefined}
              aria-disabled={enabled ? undefined : "true"}
              onClick={() => {
                if (!enabled || !callback) return;
                callback(output, request);
              }}
            >
              <ActionIcon kind={def.kind} />
              {failed && def.kind === "regenerate"
                ? t.creationTimelineRetry
                : translateTimelineKey(t, def.labelKey)}
            </button>
          );
        })}
      </span>
      {expanded && hasMedia && mediaUrl && previewKind !== "audio" && (
        <MediaLightbox
          authorizedSrc
          src={mediaUrl}
          kind={previewKind}
          ratio={lightboxRatio}
          title={request.promptText}
          prompt={request.promptText}
          onClose={() => setExpanded(false)}
        />
      )}
    </li>
  );
}
