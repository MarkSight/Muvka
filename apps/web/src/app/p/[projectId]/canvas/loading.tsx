"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function CanvasLoading() {
  const { t } = useI18n();
  return (
    <div className="flex h-[calc(100vh-3rem)] flex-col gap-3">
      <div className="flex items-center gap-3">
        <h1 className="shrink-0 text-lg font-semibold text-white">{t.canvas}</h1>
        <div className="input h-9 w-[32rem] min-w-72 max-w-full opacity-60" />
      </div>
      <LoadingPanel label={t.loading} className="min-h-0 flex-1" />
    </div>
  );
}
