"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { Film, Image as ImageIcon, Music } from "lucide-react";
import { useEffect, useState } from "react";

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
  return project.data?.project.videoRatio || "9:16";
}

function aspectRatio(ratio: string): string {
  const [w, h] = ratio.split(":").map(Number);
  return w && h && w > 0 && h > 0 ? `${w} / ${h}` : "9 / 16";
}

/** Remote/data/blob URLs load directly; local paths route through the media API. */
export function resolveMediaSrc(projectId: string, src: string | null | undefined): string | null {
  if (!src) return null;
  if (/^(https?:|data:|blob:)/i.test(src)) return src;
  return `/api/projects/${projectId}/media?path=${encodeURIComponent(src)}`;
}
const resolveSrc = resolveMediaSrc;

/**
 * Uniform image/video/audio preview with a generated-or-stub fallback. When no
 * media exists yet (or it fails to load) a placeholder is shown at the project
 * aspect ratio, labelled by generation state.
 */
export function MediaPreview({
  projectId,
  src,
  kind,
  ratio,
  state,
  alt,
  className = "",
  fit = "cover",
  onClick,
}: {
  projectId: string;
  src: string | null | undefined;
  kind: MediaKind;
  ratio: string;
  state?: string;
  alt?: string;
  className?: string;
  /**
   * How the media fills the project-ratio frame. "cover" (default) scales the
   * image up and crops it so the frame is fully filled with no empty borders;
   * "contain" shows the whole image letterboxed.
   */
  fit?: "contain" | "cover";
  /** when set on an image, the thumbnail becomes clickable (e.g. open a lightbox) */
  onClick?: () => void;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const url = resolveSrc(projectId, src);
  useEffect(() => {
    setFailed(false);
  }, [url]);
  const ok = url && !failed;

  const stateLabel =
    failed || state === "failed"
      ? t.state_failed
      : state === "generating" || state === "queued"
        ? (t as Record<string, string>)[`state_${state}`]
        : t.notGenerated;

  // Audio has no visual frame — render a slim player or a labelled stub bar.
  if (kind === "audio") {
    return ok ? (
      // biome-ignore lint/a11y/useMediaCaption: user-generated audio has no captions
      <audio controls src={url} className={`w-full ${className}`} onError={() => setFailed(true)} />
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
      style={{ aspectRatio: aspectRatio(ratio) }}
    >
      {ok ? (
        kind === "video" ? (
          // biome-ignore lint/a11y/useMediaCaption: generated video has no captions
          // biome-ignore lint/a11y/useKeyWithClickEvents: thumbnail zoom is a convenience; the card stays keyboard-operable
          <video
            src={url}
            // A click handler means this is a thumbnail that opens a larger
            // view; drop the inline controls so the click zooms instead of
            // toggling playback.
            controls={!onClick}
            preload="metadata"
            className={`h-full w-full ${fitClass} ${onClick ? "cursor-zoom-in" : ""}`}
            onError={() => setFailed(true)}
            onClick={onClick}
          />
        ) : (
          // eslint-disable-next-line @next/next/no-img-element
          // biome-ignore lint/a11y/useKeyWithClickEvents: thumbnail zoom is a convenience; the asset card stays keyboard-operable
          <img
            src={url}
            alt={alt ?? ""}
            className={`h-full w-full ${fitClass} ${onClick ? "cursor-zoom-in" : ""}`}
            onError={() => setFailed(true)}
            onClick={onClick}
          />
        )
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 text-zinc-600">
          <Icon size={22} />
          <span className="text-[11px] text-zinc-500">{stateLabel}</span>
        </div>
      )}
    </div>
  );
}
