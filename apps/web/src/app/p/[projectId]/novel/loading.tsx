"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

export default function NovelLoading() {
  const { t } = useI18n();
  return (
    <div className="space-y-6">
      <h1 className="text-18 font-medium text-fg-heading">{t.novel}</h1>
      <div className="flex items-center gap-1 border-b border-line">
        {[t.novelSetup, t.storyBible, t.chapters, t.events].map((label, index) => (
          <span key={label} className={`tab ${index === 0 ? "tab-active" : ""}`}>
            {label}
          </span>
        ))}
      </div>
      <LoadingPanel label={t.loading} />
    </div>
  );
}
