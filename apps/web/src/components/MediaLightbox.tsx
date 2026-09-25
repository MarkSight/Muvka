"use client";

import { useI18n } from "@/lib/i18n/provider";
import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type MediaKind, MediaPreview, resolveMediaSrc } from "./MediaPreview";
import { previewAspect, stageFrameSize } from "./mediaPreviewLayout";
import { useModalDialog } from "./useModalDialog";

/**
 * §7.5 stage (F3). The frame is sized from the real aspect once metadata
 * arrives and falls back to the requested ratio before that, so it settles
 * exactly once instead of jittering.
 *
 * `stageFrameSize` bounds the frame by both the available box width and the
 * aspect-scaled box height; the dialog then sizes itself to the frame. The
 * stage stays a fixed 60dvh-tall box (the pre-existing geometry — this task
 * is a token/behaviour migration, not a layout redesign) and the media is
 * `contain` inside it, which is what keeps a portrait image from widening the
 * dialog.
 */
const STAGE_BOX_HEIGHT_DVH = 60;

/** True below the §1 mobile breakpoint (768). Only drives `matchMedia`. */
const MOBILE_QUERY = "(max-width: 767px)";

function useIsMobileViewport(): boolean {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia(MOBILE_QUERY);
    const sync = () => setMobile(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  return mobile;
}

/**
 * Media lightbox: its own fixed viewport, sized from the media's
 * real aspect. Text can never compress either image dimension — long prompts
 * scroll independently in a capped information area (§7.5, ≤18dvh).
 */
export function MediaLightbox({
  projectId,
  src,
  kind,
  ratio,
  title,
  prompt,
  authorizedSrc = false,
  onClose,
}: {
  projectId?: string;
  src: string | null | undefined;
  kind: MediaKind;
  ratio: string;
  title?: string;
  prompt?: string | null;
  /** `src` is already an authorized site URL (e.g. `/api/media-versions/[id]`) and must be used verbatim, not resolved as a project-relative path. */
  authorizedSrc?: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useModalDialog(true);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [naturalAspect, setNaturalAspect] = useState<number | null>(null);
  const isMobile = useIsMobileViewport();
  const url = authorizedSrc ? (src ?? null) : projectId ? resolveMediaSrc(projectId, src) : null;
  const displayAspect = naturalAspect ?? previewAspect(ratio);

  // §7.5: "连续浏览时保持对话框宽度不小于上一次" — consecutive browsing must not
  // make the dialog narrower. The widest aspect seen so far is remembered for
  // the lifetime of this dialog instance, so stepping between a 9:16 and a
  // 21:9 item never shrinks the shell.
  const maxAspectRef = useRef(displayAspect);
  if (displayAspect > maxAspectRef.current) maxAspectRef.current = displayAspect;
  const stableAspect = Math.max(displayAspect, maxAspectRef.current);

  // §7.5: frame width = min(box width, aspect × box height); the dialog width
  // then follows the frame. `stageFrameSize` is the single owner of that
  // formula (2026-09-22 contract clause 2). It is resolved against a unit box,
  // so the returned width is the aspect-shaped proportion the CSS then clamps
  // to the §7.5 caps: the frame may not exceed 64rem wide (94vw - padding on
  // narrow viewports) nor exceed the stage's height cap.
  const frame = stageFrameSize(stableAspect, { width: 64, height: STAGE_BOX_HEIGHT_DVH });
  // The dialog is as wide as the frame plus the §5.6 20px padding on both
  // sides, never narrower than 22rem; mobile is the full viewport (§7.5).
  const dialogWidth = isMobile ? "100vw" : `min(94vw, max(22rem, ${frame.width}rem + 40px))`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new media URL resets the lightbox geometry
  useEffect(() => {
    setFailedSrc(null);
    setNaturalAspect(null);
    maxAspectRef.current = previewAspect(ratio);
  }, [url]);
  return (
    <dialog
      ref={ref}
      onCancel={onClose}
      aria-label={title || t.previewLabel}
      className="panel result-surface result-structured m-auto max-h-[94dvh] overflow-y-auto rounded-xl border border-line bg-raised p-4 shadow-modal backdrop:bg-[var(--mal-overlay-lightbox)]"
      style={{ width: dialogWidth }}
    >
      <header className="mb-3 flex items-center justify-between gap-3">
        <h2 className="min-w-0 truncate text-18 font-medium text-fg-heading">
          {title || t.previewLabel}
        </h2>
        <button type="button" className="btn-ghost shrink-0" aria-label={t.close} onClick={onClose}>
          <X size={18} aria-hidden="true" />
        </button>
      </header>
      {/* §7.3 F3: 12px radius on the stage frame, letterbox ground. */}
      <div
        className="flex h-[60dvh] min-h-32 w-full items-center justify-center overflow-hidden rounded-xl border border-line bg-letterbox"
        style={isMobile ? { height: "min(60dvh, 100dvh - 160px)" } : undefined}
      >
        {!url || failedSrc === url ? (
          <output className="p-4 text-14 text-fg-muted">{t.uiPreviewFailed}</output>
        ) : kind === "image" ? (
          <img
            src={url}
            alt={title || t.previewLabel}
            className="h-full w-full object-contain"
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget;
              if (naturalWidth > 0 && naturalHeight > 0) {
                setNaturalAspect(naturalWidth / naturalHeight);
              }
            }}
            onError={() => setFailedSrc(url)}
          />
        ) : (
          <MediaPreview
            projectId={projectId}
            authorizedSrc={authorizedSrc}
            src={src}
            kind={kind}
            ratio={ratio}
            state="succeeded"
            fit="contain"
            frame="stage"
            className="h-full w-full"
            onNaturalSize={(width, height) => setNaturalAspect(width / height)}
          />
        )}
      </div>
      {prompt && (
        // §7.5: the information area sits under the frame, scrolls on its own,
        // and is capped at 18dvh so text can never squeeze the picture.
        <details className="mt-3">
          <summary className="cursor-pointer text-13 text-fg-muted">{t.assetPromptLabel}</summary>
          <p className="mt-2 max-h-[18dvh] overflow-y-auto whitespace-pre-wrap break-words text-12 text-fg-muted">
            {prompt}
          </p>
        </details>
      )}
    </dialog>
  );
}
