"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMediaSound } from "@/lib/mediaSound/provider";
import { DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Film,
  Image as ImageIcon,
  Music,
  Pause,
  Play,
  Volume2,
  VolumeX,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { resolveMediaRenderMode, shouldRetryMediaLoad } from "./mediaFailureView";
import {
  GLOBAL_VIDEO_PLAYBACK_GROUP,
  pauseOtherPlaybackMembers,
  registerPlaybackMember,
} from "./mediaPlaybackGroup";
import { previewAspect } from "./mediaPreviewLayout";

export type MediaKind = "image" | "video" | "audio";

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
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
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

  // Audio has no visual frame — render a slim player or a labelled stub bar.
  if (kind === "audio") {
    if (renderMode === "failure") {
      return (
        <div
          data-testid="media-failure-notice"
          className={`flex items-center gap-2 rounded-md border border-red-500/40 bg-red-950/30 px-3 py-2 text-xs text-red-300 ${className}`}
        >
          <AlertTriangle size={14} />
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
        className={`flex items-center gap-2 rounded-md border border-edge bg-surface px-3 py-2 text-xs text-zinc-500 ${className}`}
      >
        <Music size={14} />
        {stateLabel}
      </div>
    );
  }

  // Literal classes so Tailwind's content scanner keeps both (no dynamic `object-${fit}`).
  const fitClass = fit === "cover" ? "object-cover" : "object-contain";

  const Icon = kind === "video" ? Film : ImageIcon;
  return (
    <div
      className={`relative overflow-hidden rounded-md border border-edge bg-surface ${className}`}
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
                className="absolute inset-0 cursor-zoom-in rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                aria-label={`${t.previewLabel}: ${alt ?? ""}`}
                onClick={onClick}
              />
            )}
          </>
        )
      ) : renderMode === "failure" ? (
        // No <img>/<video> is mounted here on purpose: a failed generation
        // shows a notice and nothing else, so no request goes out and no
        // misleading frame can appear behind the badge.
        <div
          data-testid="media-failure-notice"
          className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-red-950/20 text-red-400"
        >
          <AlertTriangle size={20} />
          <span className="px-1 text-center text-[11px] leading-tight">{failureLabel}</span>
        </div>
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-zinc-600">
          <Icon size={22} />
          <span className="text-[11px] text-zinc-500">{stateLabel}</span>
        </div>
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
  playbackGroup,
}: {
  src: string;
  fitClass: string;
  onClick?: () => void;
  onReady: () => void;
  onError: () => void;
  onNaturalSize?: (width: number, height: number) => void;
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
        <div className="absolute inset-x-1 bottom-1 flex items-center gap-1.5 rounded-full bg-black/45 px-1.5 py-1 backdrop-blur-sm">
          <button
            type="button"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/90 text-zinc-950 hover:bg-white"
            onClick={(e) => {
              e.stopPropagation();
              togglePlayback();
            }}
            aria-label={playing ? t.pauseVideo : t.playVideo}
          >
            {playing ? <Pause size={12} /> : <Play size={12} />}
          </button>
          {/* Right of play, not the trailing edge — the frame's own expand
              button (CreationCandidateCard) sits over the bottom-right corner. */}
          <button
            type="button"
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-white/90 text-zinc-950 hover:bg-white"
            onClick={(e) => {
              e.stopPropagation();
              setMuted(!muted);
            }}
            aria-label={muted ? t.unmuteVideo : t.muteVideo}
          >
            {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
          </button>
          <input
            type="range"
            min="0"
            max="100"
            step="0.1"
            value={progress}
            className="h-5 min-w-0 flex-1 cursor-pointer accent-white"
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
