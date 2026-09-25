"use client";

import { useI18n } from "@/lib/i18n/provider";
import { X } from "lucide-react";
import { useEffect, useState } from "react";
import { type MediaKind, MediaPreview, resolveMediaSrc } from "./MediaPreview";
import { previewAspect } from "./mediaPreviewLayout";
import { useModalDialog } from "./useModalDialog";

/** The image has its own fixed viewport. Text can never compress either image
 * dimension: long prompts scroll independently, with no project-ratio crop. */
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
  const url = authorizedSrc ? (src ?? null) : projectId ? resolveMediaSrc(projectId, src) : null;
  const displayAspect = naturalAspect ?? previewAspect(ratio);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new media URL resets the lightbox geometry
  useEffect(() => {
    setFailedSrc(null);
    setNaturalAspect(null);
  }, [url]);
  return (
    <dialog
      ref={ref}
      onCancel={onClose}
      aria-label={title || t.previewLabel}
      className="panel result-surface result-structured m-auto max-h-[94dvh] max-w-none overflow-y-auto p-4 backdrop:bg-black/70"
      style={{ width: `min(64rem, 94vw, max(22rem, ${displayAspect * 60}dvh))` }}
    >
      <header className="mb-3 flex items-center justify-between gap-3">
        <h2 className="min-w-0 truncate font-medium">{title || t.previewLabel}</h2>
        <button type="button" className="btn-ghost shrink-0" aria-label={t.close} onClick={onClose}>
          <X size={18} />
        </button>
      </header>
      <div className="flex h-[60dvh] min-h-32 w-full items-center justify-center overflow-hidden rounded border border-edge bg-black/20">
        {!url || failedSrc === url ? (
          <output className="p-4 text-sm text-zinc-400">{t.uiPreviewFailed}</output>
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
            className="h-full w-full"
            onNaturalSize={(width, height) => setNaturalAspect(width / height)}
          />
        )}
      </div>
      {prompt && (
        <details className="mt-3">
          <summary className="cursor-pointer text-sm text-zinc-300">{t.assetPromptLabel}</summary>
          <p className="mt-2 max-h-[18dvh] overflow-y-auto whitespace-pre-wrap break-words text-xs text-zinc-400">
            {prompt}
          </p>
        </details>
      )}
    </dialog>
  );
}
