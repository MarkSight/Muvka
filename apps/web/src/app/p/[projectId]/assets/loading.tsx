"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function AssetsLoading() {
  const { t } = useI18n();
  const tabs = [t.characters, t.scenes, t.props, t.clips, t.audio];
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-20 font-medium text-fg-heading">{t.assets}</h1>
        <div className="btn opacity-50">{t.newAsset}</div>
      </div>
      <div className="flex items-center gap-1 border-b border-line">
        {tabs.map((label, index) => (
          <span key={label} className={`tab ${index === 0 ? "tab-active" : ""}`}>
            {label}
          </span>
        ))}
      </div>
      <LoadingPanel label={t.loading} />
    </div>
  );
}
