"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";

export default function ProductionLoading() {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="shrink-0 whitespace-nowrap text-lg font-medium text-fg-heading opacity-60">
          Loading...
        </h1>
        <div className="input h-9 min-w-56 max-w-96 flex-1 opacity-60" />
      </div>
      <div className="flex items-center gap-1 border-b border-line">
        {["asset_list", "storyboard_table", "video_tracks", "shooting_plan"].map(
          (tabKind, index) => (
            <span key={tabKind} className={`tab ${index === 0 ? "tab-active" : ""}`}>
              <span className="inline-block h-4 w-20 animate-pulse rounded-lg bg-chip" />
            </span>
          ),
        )}
      </div>
      <LoadingPanel label="" />
    </div>
  );
}
