"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 小说页的加载占位，作为该路由段的 Suspense 兜底，在页面 chunk 与首屏查询就绪前显示。
 *
 * 标题与四个标签（设定、圣经、章节、事件）照抄真实页的标签条，保持首屏结构不跳版；标签是不可
 * 交互的 `span`。旋转指示器由 `LoadingPanel` 提供，没有别的常驻动画。
 */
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
