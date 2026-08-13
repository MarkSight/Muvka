"use client";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
export function SafeZoneOverlay({
  enabled,
  onToggle,
  sourceAspect,
  targetAspect,
  reframeEntryHref,
}: {
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  sourceAspect: string;
  targetAspect: string;
  reframeEntryHref?: string;
}) {
  const { t } = useI18n();
  return (
    <section className="space-y-2" data-testid="safe-zone-overlay">
      <div className="flex items-center justify-between">
        <span className="text-xs text-zinc-300">
          {t.safeZone} ({sourceAspect} → {targetAspect})
        </span>
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-xs"
          onClick={() => onToggle(!enabled)}
        >
          {enabled ? t.safeZoneEnabled : t.safeZoneDisabled}
        </button>
      </div>
      {enabled && (
        <div className="pointer-events-none relative aspect-video border border-dashed border-amber-400/70">
          <div className="absolute inset-[10%] border border-amber-400/50" />
        </div>
      )}
      {reframeEntryHref && (
        <a className="text-xs text-cyan-400" href={reframeEntryHref}>
          {t.reframe}
        </a>
      )}
    </section>
  );
}
