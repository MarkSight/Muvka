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

import { type MediaKind, MediaPreview } from "@/components/MediaPreview";
import { mediaVersionUrl } from "@/lib/client/creationHomeClient";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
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
import { useMemo } from "react";
import { explainGenerationFailure } from "./creationFailureModel";
import type {
  TimelineActionKind,
  TimelineOutputView,
  TimelineRequestView,
} from "./creationTimelineModel";
import { timelineCandidateStateKey } from "./creationTimelineModel";
import { formatMediaExtent, mediaRatioForOutput } from "./mediaVersionFormat";

/** Single-playback group: at most one candidate video plays in the timeline. */
export const TIMELINE_PLAYBACK_GROUP = "creation-timeline-candidates";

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

export function CreationCandidateCard(props: CreationCandidateCardProps) {
  const { t } = useI18n();
  const { output, request } = props;
  const ready = output.state === "ready";
  const failed =
    output.state === "failed" || output.state === "quarantined" || output.state === "deleted";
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
  const extent = formatMediaExtent({
    mediaKind,
    durationMs: output.durationMs,
    width: output.width,
    height: output.height,
  });

  const failure = explainGenerationFailure(output.errorReason);

  const actionsByKind = useMemo(
    () => new Map(output.actions.map((a) => [a.kind, a])),
    [output.actions],
  );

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

      {/* F-016: the shared MediaPreview owner renders every kind — authorized
          entry, retry/failure handling, metadata-preload video that stays
          paused until the user plays it, and single playback per timeline
          (`playbackGroup`). Anything without a stored version keeps the
          explainable placeholder frame. */}
      <span
        className="creation-candidate-frame"
        data-candidate-frame="true"
        data-candidate-has-media={hasMedia ? "true" : "false"}
      >
        {hasMedia && mediaUrl && (
          <MediaPreview
            authorizedSrc
            videoMuted
            playbackGroup={TIMELINE_PLAYBACK_GROUP}
            src={mediaUrl}
            kind={previewKind}
            ratio={mediaRatioForOutput(output)}
            state="succeeded"
            alt={output.id}
            className="creation-candidate-media"
          />
        )}
        {!hasMedia && (
          <>
            <KindIcon mediaKind={mediaKind} />
            <span className="break-words text-xs">
              {mediaKind}
              {extent ? ` · ${extent}` : ""}
              {` · #${output.ordinal + 1}`}
            </span>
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
        {hasMedia && (
          <span className="break-words text-xs">
            {mediaKind}
            {extent ? ` · ${extent}` : ""}
            {` · #${output.ordinal + 1}`}
          </span>
        )}
      </span>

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
                if (enabled && callback) callback(output, request);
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
    </li>
  );
}
