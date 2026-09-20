"use client";

/**
 * Creation candidate card (首页会话式生成与项目选择 D-006/D-025/D-013,
 * T-E06-F07-037).
 *
 * One candidate output of a generation request:
 *   - ready with a stored version: an inline image, audio or video preview.
 *     Video is muted and never autoplays; images lazy-load.
 *   - otherwise: a placeholder frame with kind and technical metadata.
 *   - failed/quarantined: the error reason is rendered instead (D-013 可解释).
 *   - lateResult / native-audio badges per D-025.
 *
 * Next-step actions render only when the parent provided the callback
 * (an absent capability is never a dead button) and are disabled with a
 * reason when the candidate's capability gate says so
 * (`creationTimelineModel.nextActionsForOutput`).
 */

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
import type {
  TimelineActionKind,
  TimelineOutputView,
  TimelineRequestView,
} from "./creationTimelineModel";
import { timelineCandidateStateKey } from "./creationTimelineModel";
import { formatMediaExtent } from "./mediaVersionFormat";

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
  const extent = formatMediaExtent({
    mediaKind: output.mediaKind ?? request.modality,
    durationMs: output.durationMs,
    width: output.width,
    height: output.height,
  });
  const mediaKind = output.mediaKind ?? request.modality;
  const hasMedia = ready && Boolean(output.mediaVersionId);
  const mediaSrc = output.mediaVersionId
    ? `/api/media-versions/${encodeURIComponent(output.mediaVersionId)}`
    : null;

  const actionsByKind = useMemo(
    () => new Map(output.actions.map((a) => [a.kind, a])),
    [output.actions],
  );

  return (
    <li
      className="creation-candidate-card"
      data-candidate-state={output.state}
      data-candidate-id={output.id}
      data-candidate-has-media={hasMedia}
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

      <span className="creation-candidate-frame" data-candidate-frame="true">
        {hasMedia && mediaKind === "video" && (
          <video src={mediaSrc ?? undefined} preload="metadata" muted playsInline controls />
        )}
        {hasMedia && mediaKind === "image" && (
          <img src={mediaSrc ?? undefined} loading="lazy" alt="" />
        )}
        {hasMedia && mediaKind === "audio" && (
          // biome-ignore lint/a11y/useMediaCaption: generated audio versions do not have a caption track.
          <audio src={mediaSrc ?? undefined} preload="metadata" controls />
        )}
        {!hasMedia && <KindIcon mediaKind={mediaKind} />}
        {!hasMedia && (
          <span className="break-words text-xs">
            {mediaKind}
            {extent ? ` · ${extent}` : ""}
            {` · #${output.ordinal + 1}`}
          </span>
        )}
        {ready && !hasMedia && (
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
