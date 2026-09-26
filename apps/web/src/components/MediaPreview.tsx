"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMediaSound } from "@/lib/mediaSound/provider";
import { formatDuration } from "@markartland/shared/mediaFormat";
import { DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Film,
  Image as ImageIcon,
  Maximize2,
  Music,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { resolveMediaRenderMode, shouldRetryMediaLoad } from "./mediaFailureView";
import {
  GLOBAL_VIDEO_PLAYBACK_GROUP,
  pauseOtherPlaybackMembers,
  registerPlaybackMember,
} from "./mediaPlaybackGroup";
import { previewAspect } from "./mediaPreviewLayout";

export type MediaKind = "image" | "video" | "audio";

/**
 * §7.3 frame tier. Purely presentational: it selects the frame's corner
 * radius and how dense the §7.6 overlay is. It never changes the frame's
 * aspect, the fit, or any behaviour — `MediaPreview` stays the single frame
 * owner (2026-09-22 contract clause 2).
 *
 * - `micro`   F0  4px  (`media-thumb-micro`) — no overlay at all
 * - `compact` F1  8px  — only the top-right status and the bottom-left duration
 * - `card`    F2  8px  — full overlay density (the default)
 * - `stage`   F3  12px — full overlay density plus a visible control bar chrome
 */
export type MediaFrameTier = "micro" | "compact" | "card" | "stage";

/** §7.3 radii, by registered/three-step shape (§5.1). */
const FRAME_RADIUS_CLASS: Record<MediaFrameTier, string> = {
  micro: "rounded-keycap",
  compact: "rounded-lg",
  card: "rounded-lg",
  stage: "rounded-xl",
};

/** The default tier keeps today's rendering: 8px inner, full overlay. */
const DEFAULT_FRAME: MediaFrameTier = "card";

/**
 * Single aspect ratio per project, sourced from project.videoRatio (default
 * 9:16). All media previews in the project share it so the gallery stays
 * uniform.
 */
export function useProjectRatio(projectId: string): string {
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { videoRatio: string } }>(`/api/projects/${projectId}`),
  });
  return project.data?.project.videoRatio || DEFAULT_VIDEO_RATIO;
}

function aspectRatio(ratio: string): string {
  return String(previewAspect(ratio, previewAspect(DEFAULT_VIDEO_RATIO)));
}

/** Remote/data/blob URLs load directly; local paths route through the media API. */
export function resolveMediaSrc(projectId: string, src: string | null | undefined): string | null {
  if (!src) return null;
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  return `/api/projects/${projectId}/media?path=${encodeURIComponent(src)}`;
}
const resolveSrc = resolveMediaSrc;

function urlWithRetryToken(url: string, retryKey: number): string {
  if (retryKey === 0) return url;
  if (!url.startsWith("/api/")) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}retry=${retryKey}`;
}

/**
 * Uniform image/video/audio preview with a generated-or-stub fallback. When no
 * media exists yet (or it fails to load) a placeholder is shown at the project
 * aspect ratio, labelled by generation state.
 *
 * A failed generation is deliberately picture-less (D-002): `state === "failed"`
 * renders the failure notice and mounts no media element, so neither a stale
 * file from an earlier run nor a stand-in frame borrowed from a neighbouring
 * object can be mistaken for a result.
 *
 * F-016: two additive opt-ins exist for authorization-scoped callers (the
 * creation timeline). `authorizedSrc` takes an already-authorized site URL
 * verbatim (e.g. `/api/media-versions/[id]`) instead of resolving a project
 * path, so private-scope candidates reuse this preview without a projectId.
 * `playbackGroup` enforces single playback inside the group: starting one
 * member pauses the others. It defaults to the site-wide group (2026-09-24:
 * at most one video plays anywhere on the site at a time) — pass a narrower
 * group id to scope coordination to just one surface.
 */
export function MediaPreview({
  projectId,
  src,
  kind,
  ratio,
  state,
  alt,
  className = "",
  fit = "contain",
  viewport = "ratio",
  onClick,
  onNaturalSize,
  authorizedSrc = false,
  playbackGroup = GLOBAL_VIDEO_PLAYBACK_GROUP,
  frame = DEFAULT_FRAME,
  duration,
  selected = false,
  onRetry,
}: {
  projectId?: string;
  src: string | null | undefined;
  kind: MediaKind;
  ratio: string;
  state?: string;
  alt?: string;
  className?: string;
  /**
   * How the media fills the project-ratio frame. "cover" scales the
   * image up and crops it so the frame is fully filled with no empty borders;
   * "contain" (default) shows the whole image letterboxed.
   */
  fit?: "contain" | "cover";
  /** Use a compact square viewport for comparison strips and dense table rows. */
  viewport?: "ratio" | "square";
  /** when set on an image, the thumbnail becomes clickable (e.g. open a lightbox) */
  onClick?: () => void;
  /**
   * Reports the media's intrinsic pixel size once metadata is available
   * (image `onLoad`, video `loadedmetadata`); never called for audio. Fires
   * at most once per resolved src — a src change resets the report. Optional
   * and additive: omitting it is a strict no-op for every existing caller.
   */
  onNaturalSize?: (width: number, height: number) => void;
  /**
   * `src` is already an authorized site URL and must be used verbatim (the
   * owner-checked media entry), not resolved as a project-relative path.
   */
  authorizedSrc?: boolean;
  /**
   * Single-playback group: while mounted, this preview joins the group and
   * starting playback pauses every other member of the same group. Defaults
   * to the site-wide group; pass a narrower id to scope coordination.
   */
  playbackGroup?: string;
  /**
   * §7.3 presentation tier. Additive and purely visual: it only picks the
   * frame's corner radius (4/8/8/12) and the §7.6 overlay density. Omitting it
   * keeps the historical rendering exactly (8px inner radius, full overlay),
   * so every existing caller is unaffected.
   */
  frame?: MediaFrameTier;
  /**
   * Known media duration in seconds. Rendered as the §7.6 bottom-left `m:ss`
   * pill; when omitted the pill is derived from the `<video>`'s own metadata.
   */
  duration?: number | null;
  /** Draws the §7.6 top-right selection check (F1–F4). */
  selected?: boolean;
  /**
   * Offers §7.8's "retry" affordance on a failed generation. Presentation
   * only — the existing automatic load-retry timer is untouched.
   */
  onRetry?: () => void;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  // §7.6 bottom-left duration pill: an explicit `duration` prop wins, then the
  // `<video>`'s own metadata; audio/image have neither, so no pill is drawn.
  const [mediaDuration, setMediaDuration] = useState<number | null>(null);
  const url = authorizedSrc ? (src ?? null) : projectId ? resolveSrc(projectId, src) : null;
  const naturalSizeReportedForUrlRef = useRef<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset load failure when the resolved media URL changes
  useEffect(() => {
    setFailed(false);
    setRetryKey(0);
    naturalSizeReportedForUrlRef.current = null;
  }, [url]);
  useEffect(() => {
    if (!shouldRetryMediaLoad({ state, hasSrc: !!url, loadFailed: failed })) return;
    const retryDelayMs = kind === "video" ? 1200 : 1800;
    const timer = window.setTimeout(() => {
      setRetryKey((value) => value + 1);
      setFailed(false);
    }, retryDelayMs);
    return () => clearTimeout(timer);
  }, [failed, kind, state, url]);

  const mediaUrl = url ? urlWithRetryToken(url, retryKey) : null;
  const renderMode = resolveMediaRenderMode({ state, hasSrc: !!mediaUrl, loadFailed: failed });
  const ok = renderMode === "media" && mediaUrl;
  const handleLoad = () => setFailed(false);
  const handleError = () => setFailed(true);
  const reportNaturalSize = (width: number, height: number) => {
    if (!onNaturalSize || !url) return;
    if (!(width > 0) || !(height > 0)) return;
    if (naturalSizeReportedForUrlRef.current === url) return;
    naturalSizeReportedForUrlRef.current = url;
    onNaturalSize(width, height);
  };

  const stateLabel =
    failed || state === "failed"
      ? t.state_failed
      : state === "generating" || state === "queued"
        ? (t as Record<string, string>)[`state_${state}`]
        : t.notGenerated;
  const failureLabel = t.mediaGenerationFailed;
  // §7.8 "生成中": a confirming progress bar only exists when the caller
  // supplied a duration; otherwise the bar is the spec's static 30% hint.
  const isGenerating = !failed && state === "generating";
  const durationSeconds = duration ?? mediaDuration;
  const durationLabel =
    durationSeconds !== null && Number.isFinite(durationSeconds) && durationSeconds >= 0
      ? formatDuration(durationSeconds)
      : null;
  const stale = state === "stale";

  if (kind === "audio") {
    if (renderMode === "failure") {
      return (
        <div
          data-testid="media-failure-notice"
          className={`flex items-center gap-2 rounded-lg border border-status-danger-border bg-status-danger-soft px-3 py-2 text-12 text-status-danger-fg ${className}`}
        >
          <AlertTriangle size={14} aria-hidden="true" />
          {failureLabel}
        </div>
      );
    }
    return ok ? (
      // biome-ignore lint/a11y/useMediaCaption: user-generated audio has no captions
      <audio
        controls
        src={mediaUrl}
        className={`w-full ${className}`}
        onCanPlay={handleLoad}
        onError={handleError}
      />
    ) : (
      <div
        className={`flex items-center gap-2 rounded-lg border border-line bg-panel px-3 py-2 text-12 text-fg-subtle ${className}`}
      >
        <Music size={14} aria-hidden="true" />
        {stateLabel}
      </div>
    );
  }

  // Literal classes so Tailwind's content scanner keeps both (no dynamic `object-${fit}`).
  const fitClass = fit === "cover" ? "object-cover" : "object-contain";

  const Icon = kind === "video" ? Film : ImageIcon;
  // §7.6 overlay density. F0 carries none; F1 keeps only the status and the
  // duration; F2/F3 get the full set. A placeholder or failure frame is not
  // "media on screen", so it gets no overlay either.
  const overlayTier: "none" | "compact" | "full" =
    frame === "micro" || !ok ? "none" : frame === "compact" ? "compact" : "full";
  return (
    <div
      className={`relative overflow-hidden border border-line bg-letterbox ${FRAME_RADIUS_CLASS[frame]} ${className}`}
      style={{ aspectRatio: viewport === "square" ? "1" : aspectRatio(ratio) }}
    >
      {ok ? (
        kind === "video" ? (
          <VideoPreview
            src={mediaUrl}
            fitClass={fitClass}
            onClick={onClick}
            onReady={handleLoad}
            onError={handleError}
            onNaturalSize={reportNaturalSize}
            onDuration={setMediaDuration}
            playbackGroup={playbackGroup}
          />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          <>
            <img
              src={mediaUrl}
              alt={alt ?? ""}
              // Grids (assets, production, canvas) can hold dozens of full-res
              // images. Lazy + async decode keeps offscreen thumbnails from all
              // downloading and decoding on the main thread at once.
              loading="lazy"
              decoding="async"
              className={`absolute inset-0 h-full w-full ${fitClass} ${onClick ? "cursor-zoom-in" : ""}`}
              onLoad={(event) => {
                handleLoad();
                reportNaturalSize(
                  event.currentTarget.naturalWidth,
                  event.currentTarget.naturalHeight,
                );
              }}
              onError={handleError}
            />
            {onClick && (
              <button
                type="button"
                className="absolute inset-0 cursor-zoom-in rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                aria-label={`${t.previewLabel}: ${alt ?? ""}`}
                onClick={onClick}
              />
            )}
          </>
        )
      ) : renderMode === "failure" ? (
        // No <img>/<video> is mounted here on purpose: a failed generation
        // shows a notice and nothing else, so no request goes out and no
        // misleading frame can appear behind the badge (D-002 / §7.8).
        <div
          data-testid="media-failure-notice"
          className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-status-danger-soft text-status-danger-fg"
        >
          <AlertTriangle size={20} aria-hidden="true" />
          <span className="select-none px-1 text-center text-11">{failureLabel}</span>
        </div>
      ) : (
        // §7.8 未生成 / 排队 / 生成中: one shared box, same 20px icon + 11px
        // label, so a state change never resizes the frame.
        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-fg-subtle">
          {isGenerating ? (
            <span
              data-state-icon="running"
              className="h-2 w-2 animate-pulse rounded-full bg-status-running"
              aria-hidden="true"
            />
          ) : (
            <Icon size={20} aria-hidden="true" />
          )}
          <span className="select-none px-1 text-center text-11">{stateLabel}</span>
          {isGenerating && (
            <span className="text-11 tabular-nums text-fg-subtle">{durationLabel}</span>
          )}
        </div>
      )}

      {isGenerating && (
        // §7.8 生成中: 2px running-coloured bar on the frame's bottom edge.
        <span
          aria-hidden="true"
          data-progress="generating"
          className="absolute inset-x-0 bottom-0 h-0.5 bg-status-running"
        />
      )}

      {overlayTier !== "none" && (
        <FrameOverlays
          kind={kind}
          ratio={ratio}
          tier={overlayTier}
          durationLabel={durationLabel}
          selected={selected}
          stale={stale}
          onZoom={onClick}
          labels={{ preview: t.previewLabel, expired: t.state_expired }}
        />
      )}
    </div>
  );
}

function VideoPreview({
  src,
  fitClass,
  onClick,
  onReady,
  onError,
  onNaturalSize,
  onDuration,
  playbackGroup,
}: {
  src: string;
  fitClass: string;
  onClick?: () => void;
  onReady: () => void;
  onError: () => void;
  onNaturalSize?: (width: number, height: number) => void;
  /** Reports the element's own duration for the §7.6 bottom-left pill. */
  onDuration?: (seconds: number) => void;
  playbackGroup?: string;
}) {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  // 2026-09-25: mute is one site-wide switch (`useMediaSound`), not a
  // per-player flag — unmuting any video unmutes every video, current and
  // future, instead of leaving the others silently muted.
  const { muted, setMuted } = useMediaSound();

  // F-016 single playback: join the group while mounted. The registry only
  // coordinates elements — pausing the siblings happens in `pauseSiblings`,
  // called both from our own toggle and from a native/keyboard play event.
  useEffect(() => {
    const video = videoRef.current;
    if (!playbackGroup || !video) return;
    return registerPlaybackMember(playbackGroup, video);
  }, [playbackGroup]);

  const pauseSiblings = () => {
    const video = videoRef.current;
    if (!playbackGroup || !video) return;
    pauseOtherPlaybackMembers(playbackGroup, video);
  };

  const syncProgress = () => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) {
      setProgress(0);
      return;
    }
    setProgress((video.currentTime / video.duration) * 100);
  };

  const togglePlayback = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      pauseSiblings();
      void video
        .play()
        .then(() => setPlaying(true))
        .catch(() => undefined);
    } else {
      video.pause();
      setPlaying(false);
    }
  };

  const seek = (value: number) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    video.currentTime = (value / 100) * video.duration;
    setProgress(value);
  };

  return (
    <>
      {/* biome-ignore lint/a11y/useMediaCaption: generated video has no captions */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: preview click is a thumbnail/lightbox shortcut */}
      <video
        ref={videoRef}
        src={src}
        preload="metadata"
        playsInline
        muted={muted}
        className={`h-full w-full ${fitClass} ${onClick ? "cursor-zoom-in" : "cursor-pointer"}`}
        onError={onError}
        onClick={onClick ?? togglePlayback}
        onLoadedMetadata={(event) => {
          onReady();
          syncProgress();
          const video = event.currentTarget;
          onNaturalSize?.(video.videoWidth, video.videoHeight);
          if (Number.isFinite(video.duration) && video.duration > 0) {
            onDuration?.(video.duration);
          }
        }}
        onLoadedData={onReady}
        onCanPlay={onReady}
        onTimeUpdate={syncProgress}
        onPause={() => setPlaying(false)}
        onPlay={() => {
          // Native controls / keyboard play bypass our toggle: still enforce
          // the group's single-playback contract (F-016).
          pauseSiblings();
          setPlaying(true);
        }}
        onEnded={() => setPlaying(false)}
      />
      {!onClick && (
        /* §7.7 control bar: inside the frame's bottom edge, 28 high, pill,
           scrim ground. Two of the §2.5 media tokens (`scrim`,
           `control-bg/fg`) are already Tailwind colour names; the rest are
           Tier-3 singletons with no Tailwind name yet (tailwind.config.ts is
           outside this task's file scope), so they are consumed as CSS
           variables in `style` — still tokens, never literals (D-007). */
        <div
          data-control-bar="video"
          className="absolute inset-x-1 bottom-1 flex h-7 items-center gap-1.5 rounded-full bg-media-scrim px-1.5 backdrop-blur-sm"
          style={{ background: "var(--mal-media-scrim)" }}
        >
          <button
            type="button"
            className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full after:absolute after:-inset-3 after:content-['']"
            style={controlButtonStyle}
            onClick={(e) => {
              e.stopPropagation();
              togglePlayback();
            }}
            aria-label={playing ? t.pauseVideo : t.playVideo}
          >
            {playing ? (
              <Pause size={12} aria-hidden="true" />
            ) : (
              <Play size={12} aria-hidden="true" />
            )}
          </button>
          {/* Right of play, not the trailing edge — the frame's own expand
              button (CreationCandidateCard) sits over the bottom-right corner. */}
          <button
            type="button"
            className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full after:absolute after:-inset-3 after:content-['']"
            style={controlButtonStyle}
            onClick={(e) => {
              e.stopPropagation();
              setMuted(!muted);
            }}
            aria-label={muted ? t.unmuteVideo : t.muteVideo}
          >
            {muted ? (
              <VolumeX size={12} aria-hidden="true" />
            ) : (
              <Volume2 size={12} aria-hidden="true" />
            )}
          </button>
          {/* §7.7 progress: 4px pill track, 28px hit area. The native range
              keeps its keyboard contract (arrows ±1s / Home / End). Track and
              thumb colours come from the fixed media tokens so they do not
              follow the theme (D-007); the already-played portion is the
              element's own `color`, exposed to the track gradient below. */}
          <input
            type="range"
            min="0"
            max="100"
            step="0.1"
            value={progress}
            className="h-7 min-w-0 flex-1 cursor-pointer"
            style={{
              appearance: "none",
              background: "transparent",
              color: "var(--mal-media-overlay-fg)",
              // `--mal-media-overlay-fg` is a plain #fff RGB triple; build the
              // played/unplayed split from the two registered tokens.
              backgroundImage: `linear-gradient(to right, rgb(var(--mal-media-overlay-fg)) 0%, rgb(var(--mal-media-overlay-fg)) ${progress}%, var(--mal-media-overlay-muted) ${progress}%, var(--mal-media-overlay-muted) 100%)`,
              backgroundSize: "100% 4px",
              backgroundPosition: "center",
              backgroundRepeat: "no-repeat",
            }}
            onClick={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onChange={(e) => seek(Number(e.currentTarget.value))}
            aria-label={t.videoProgress}
          />
        </div>
      )}
    </>
  );
}

/** §7.7: 20px round control button on the fixed control ground (D-007). */
const controlButtonStyle: CSSProperties = {
  background: "var(--mal-media-control-bg)",
  color: "rgb(var(--mal-media-control-fg))",
};

/**
 * §7.6 画框叠加层 (D-015). Positions are fixed: top-left type glyph + ratio,
 * top-right status/selection, bottom-left duration, bottom-right zoom.
 * Every surface here uses the §2.5 fixed media tokens so the overlay does not
 * change with the theme (D-007) — the picture underneath does not change
 * either.
 *
 * Density by tier: F1 shows only the status and the duration; F2/F3 show the
 * full set. F0 renders no overlay at all (handled by the caller).
 */
function FrameOverlays({
  kind,
  ratio,
  tier,
  durationLabel,
  selected,
  stale,
  onZoom,
  labels,
}: {
  kind: MediaKind;
  ratio: string;
  tier: "compact" | "full";
  durationLabel: string | null;
  selected: boolean;
  stale: boolean;
  onZoom?: () => void;
  labels: { preview: string; expired: string };
}) {
  return (
    <>
      {tier === "full" && (
        <span
          data-overlay="top-left"
          className="pointer-events-none absolute left-1.5 top-1.5 flex h-5 select-none items-center gap-1 rounded-full px-1.5 backdrop-blur-sm"
          style={{ background: "var(--mal-media-scrim)" }}
        >
          {kind === "video" ? (
            <Film size={12} style={overlayFgStyle} aria-hidden="true" />
          ) : (
            <ImageIcon size={12} style={overlayFgStyle} aria-hidden="true" />
          )}
          <span className="text-10 font-semibold tabular-nums" style={overlayFgStyle}>
            {ratio}
          </span>
          {stale && (
            <span className="text-10 font-semibold" style={overlayFgStyle}>
              {labels.expired}
            </span>
          )}
        </span>
      )}
      <span data-overlay="top-right" className="pointer-events-none absolute right-1.5 top-1.5">
        {selected ? (
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent">
            <Check
              size={12}
              style={{ color: "rgb(var(--mal-media-overlay-fg))" }}
              aria-hidden="true"
            />
          </span>
        ) : (
          /* §2.4: an 8px state dot. On a picture it must use the fixed
             overlay colour so it stays legible over any frame. */
          <span
            data-state-dot="media"
            className="block h-2 w-2 rounded-full ring-1 ring-media-scrim"
            style={{ background: "rgb(var(--mal-media-overlay-fg))" }}
          />
        )}
      </span>
      {durationLabel && (
        <span
          data-overlay="bottom-left"
          className="pointer-events-none absolute bottom-1.5 left-1.5 flex h-5 select-none items-center rounded-full px-1.5 text-10 font-semibold tabular-nums backdrop-blur-sm"
          style={{ ...overlayFgStyle, background: "var(--mal-media-scrim)" }}
        >
          {durationLabel}
        </span>
      )}
      {tier === "full" && onZoom && (
        <button
          type="button"
          data-overlay="bottom-right"
          className="absolute bottom-1.5 right-1.5 flex h-6 w-6 items-center justify-center rounded-full after:absolute after:-inset-2.5 after:content-['']"
          style={controlButtonStyle}
          aria-label={labels.preview}
          onClick={(event) => {
            event.stopPropagation();
            onZoom();
          }}
        >
          <Maximize2 size={12} aria-hidden="true" />
        </button>
      )}
    </>
  );
}

/** §2.5/D-007: `--mal-media-overlay-fg` is a fixed white in both themes. */
const overlayFgStyle: CSSProperties = { color: "rgb(var(--mal-media-overlay-fg))" };
