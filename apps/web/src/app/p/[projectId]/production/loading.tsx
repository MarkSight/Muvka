"use client";

import { LoadingPanel } from "@/components/StageLoadingShell";
import { PageToolbar } from "@/components/shell/PageToolbar";

/**
 * production 阶段的段级 loading 骨架：占位块先撑起工具行（标题、选集占位、页签）和内容区，避免切阶段时布局跳动。
 *
 * 页签的 kind 列表要与 `production/page.tsx` 的四个页签保持一致，顺序错位会让骨架与真实布局对不上。
 * 这里只画静态占位，不读取任何查询；`LoadingPanel` 的 label 传空串，所以只有转圈图标没有文字。
 */
export default function ProductionLoading() {
  return (
    <div className="space-y-4">
      <PageToolbar
        title="Loading..."
        className="opacity-60"
        tabs={
          <div className="flex items-center gap-1">
            {["asset_list", "storyboard_table", "video_tracks", "shooting_plan"].map(
              (tabKind, index) => (
                <span key={tabKind} className={`tab ${index === 0 ? "tab-active" : ""}`}>
                  <span className="inline-block h-4 w-20 animate-pulse rounded-lg bg-chip" />
                </span>
              ),
            )}
          </div>
        }
      >
        <div className="input h-9 min-w-56 max-w-96 flex-1" />
      </PageToolbar>
      <LoadingPanel label="" />
    </div>
  );
}
