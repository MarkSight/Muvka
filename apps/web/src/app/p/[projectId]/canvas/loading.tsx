"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 画布页的加载占位，作为该路由段的 Suspense 兜底，在页面 chunk 与项目类型查询就绪前显示。
 *
 * 标题与右侧的占位输入框照抄真实表头的位置与尺寸（占位框用的是 `EpisodeSelect` 的默认宽度
 * 档 `min-w-56 max-w-96 flex-1`），加载完成后表头不会跳动；占位框是 `div`，不可交互。
 * 旋转指示器由 `LoadingPanel` 提供，没有别的常驻动画。
 */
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
