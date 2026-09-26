"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 剧本分段的加载占位：分段数据到达前先渲染标题与标签条骨架，避免整页白屏。
 *
 * 骨架里的标签只按默认场景（骨架 / 策略 / 剧集剧本）画三格，与真实标签条的格数可能不同——
 * 这里不读项目场景，读到数据后由 `script/page.tsx` 接管。
 */
export default function ScriptLoading() {
  const { t } = useI18n();
  return (
    <div className="space-y-6">
      <h1 className="text-18 font-medium text-fg-heading">{t.script}</h1>
      <div className="space-y-3">
        <div className="flex items-center gap-1 border-b border-line">
          {[t.skeleton, t.strategy, t.episodeScripts].map((label, index) => (
            <span key={label} className={`tab ${index === 0 ? "tab-active" : ""}`}>
              {label}
            </span>
          ))}
        </div>
        <LoadingPanel label={t.loading} className="min-h-[60vh]" />
      </div>
    </div>
  );
}
