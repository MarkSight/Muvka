"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function CanvasLoading() {
  const { t } = useI18n();
  return (
    <div className="flex h-[calc(100vh-3rem)] flex-col gap-3">
      <div className="flex items-center gap-3">
        <h1 className="shrink-0 text-18 font-medium text-fg-heading">{t.canvas}</h1>
        <div className="input h-9 min-w-56 max-w-96 flex-1 opacity-60" />
      </div>
      <LoadingPanel label={t.loading} className="min-h-0 flex-1" />
    </div>
  );
}
