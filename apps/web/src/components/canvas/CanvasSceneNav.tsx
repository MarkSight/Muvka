"use client";

/**
 * 瀑布视图的场景快速跳转条。
 *
 * 数据通道：场景列表与当前激活项都是 props；滚动位置跟踪与 `activeKey` 的计算在
 *   `CanvasWaterfallView.tsx`，本组件只渲染与回调。
 * 边界：纯展示组件——不读滚动位置、不发请求、不改瀑布布局。
 * 状态：`items.length <= 1` 时整体不渲染（单个或零个分组导航没有意义）；没有 loading/error。
 * 响应式：不分档，纵向排列并自带滚动。
 * 动画：无。
 * 不变量：被 `InfiniteCanvasWaterfall.test.ts` 按源码文本扫描：以 import 开头的行不得引入 query 层。
 */
import { useI18n } from "@/lib/i18n/provider";

/** 一个场景跳转项；`key` 与瀑布分组的 sectionKey 一致（未分组项为 `UNGROUPED_SCENE`）。 */
export interface CanvasSceneNavItem {
  key: number;
  label: string;
  count: number;
}

export interface CanvasSceneNavProps {
  items: CanvasSceneNavItem[];
  /** 当前视口所在的场景键；null 表示还没定位到任何场景 */
  activeKey: number | null;
  onJump: (sectionKey: number) => void;
}

/**
 * 渲染跳转条；点击一项把该场景的 sectionKey 交给调用方去滚动。
 */
export function CanvasSceneNav({ items, activeKey, onJump }: CanvasSceneNavProps) {
  const { t } = useI18n();
  // 单个（或零个）分组没有导航价值，渲染出来只是噪声。
  if (items.length <= 1) return null;

  return (
    <nav
      data-testid="canvas-scene-nav"
      aria-label={t.canvasQuickJump}
      className="flex max-h-full flex-col gap-0.5 overflow-y-auto border-r border-line bg-panel p-1.5 text-12"
    >
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          data-testid="canvas-scene-nav-item"
          data-active={item.key === activeKey}
          aria-current={item.key === activeKey ? "true" : undefined}
          title={`${item.label} (${item.count})`}
          className={`flex items-center justify-between gap-2 rounded-full px-2 py-1 text-left ${
            item.key === activeKey
              ? "bg-accent-soft text-accent-fg"
              : "text-fg-muted hover:bg-hover"
          }`}
          onClick={() => onJump(item.key)}
        >
          <span className="truncate">{item.label}</span>
          <span className="shrink-0 text-10 text-fg-subtle">{item.count}</span>
        </button>
      ))}
    </nav>
  );
}
