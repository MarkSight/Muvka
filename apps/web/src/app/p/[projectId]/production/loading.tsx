"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function ProductionLoading() {
  const { t } = useI18n();
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 overflow-x-auto">
        <h1 className="shrink-0 whitespace-nowrap text-lg font-semibold text-white">
          {t.production}
        </h1>
        <div className="input h-9 w-[32rem] min-w-72 max-w-full shrink opacity-60" />
      </div>
      <div className="flex items-center gap-1 border-b border-edge">
        {[t.shootingPlan, t.assetList, t.storyboardTable, t.storyboardPanel, t.videoTracks].map(
          (label, index) => (
            <span key={label} className={`tab ${index === 0 ? "tab-active" : ""}`}>
              {label}
            </span>
          ),
        )}
      </div>
      <LoadingPanel label={t.loading} />
    </div>
  );
}
