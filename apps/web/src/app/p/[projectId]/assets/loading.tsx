"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { useI18n } from "@/lib/i18n/provider";

/**
 * 资产库的加载占位，作为该路由段的 Suspense 兜底，在页面 chunk 与 `["assets", projectId]`
 * 首次返回前显示。
 *
 * 骨架照抄真实页的首屏结构：标题、右上新建按钮、类型标签条、下方的加载面板。这里的按钮与标签
 * 都是不可交互的 `div`/`span`（加载态点不动反而更清楚），标签固定铺五档，与 `comic_drama`
 * 项目的可见类型一致；`game_promo` 多出的三档不铺位。
 */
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
