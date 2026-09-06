"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function ProductionLoading() {
  const { t } = useI18n();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="shrink-0 whitespace-nowrap text-lg font-semibold text-white">
          {t.production}
        </h1>
        <div className="input h-9 min-w-56 max-w-96 flex-1 opacity-60" />
      </div>
      <div className="flex items-center gap-1 border-b border-edge">
        {[t.shootingPlan, t.assetList, t.storyboardTable, t.videoTracks].map((label, index) => (
          <span key={label} className={`tab ${index === 0 ? "tab-active" : ""}`}>
            {label}
          </span>
        ))}
      </div>
      <LoadingPanel label={t.loading} />
    </div>
  );
}
