"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

/**
 * Agent 控制台的加载占位，作为该路由段的 Suspense 兜底，在页面 chunk 与首屏查询就绪前显示。
 *
 * 外层尺寸（`h-[calc(100vh-3rem)]`、`gap-4`、`w-72`）与真实页面一致，加载完成时不会跳版；
 * 右侧三个占位块只负责撑起 rail 的高度节奏，不逐一对应 rail 的四个面板。
 * 旋转指示器由 `LoadingPanel` 提供（HTML 元素上的 `transform` 动画），没有别的常驻动画。
 */
export default function AgentLoading() {
  const { t } = useI18n();
  return (
    <div className="flex h-[calc(100vh-3rem)] gap-4">
      <section className="panel flex min-w-0 flex-1 flex-col overflow-hidden">
        <LoadingPanel label={t.loading} className="min-h-full" />
      </section>
      <aside className="w-72 shrink-0 space-y-4 overflow-y-auto">
        <div className="panel h-24 p-3" />
        <div className="panel h-56 p-3" />
        <div className="panel h-36 p-3" />
      </aside>
    </div>
  );
}
