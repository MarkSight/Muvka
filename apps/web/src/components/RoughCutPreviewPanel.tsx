"use client";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
export function RoughCutPreviewPanel({
  status,
  previewUrl,
  captionUrl,
  estimatedWaitSec,
  qualityNote,
  failureReason,
}: {
  status: "ready" | "unavailable" | "processing" | "failed";
  previewUrl?: string;
  captionUrl?: string;
  estimatedWaitSec?: number;
  qualityNote?: string;
  failureReason?: string;
}) {
  const { t } = useI18n();
  const message =
    status === "unavailable"
      ? t.notConfigured
      : status === "processing"
        ? `${status}${estimatedWaitSec ? ` (${estimatedWaitSec}s)` : ""}`
        : (failureReason ?? status);
  return (
    <section className="space-y-2" data-testid="rough-cut-preview-panel">
      <h3 className="text-xs font-medium text-zinc-300">{t.roughCutPreview}</h3>
      {status === "ready" && previewUrl ? (
        <>
          <video controls src={previewUrl} className="w-full rounded">
            <track
              kind="captions"
              srcLang="en"
              src={captionUrl ?? "data:text/vtt,WEBVTT"}
              label="Captions"
            />
          </video>
          {qualityNote && <p className="text-xs text-zinc-500">{qualityNote}</p>}
        </>
      ) : (
        <p className="text-xs text-zinc-500">{message}</p>
      )}
    </section>
  );
}
