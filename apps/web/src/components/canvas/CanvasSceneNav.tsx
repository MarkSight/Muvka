"use client";

import { useI18n } from "@/lib/i18n/provider";

/*
 * Quick-jump scene navigation for the waterfall view (D-018). Pure
 * presentational component — scroll position tracking and the resulting
 * `activeKey` are computed by CanvasWaterfallView.tsx, not here.
 */

export interface CanvasSceneNavItem {
  key: number;
  label: string;
  count: number;
}

export interface CanvasSceneNavProps {
  items: CanvasSceneNavItem[];
  activeKey: number | null;
  onJump: (sectionKey: number) => void;
}

export function CanvasSceneNav({ items, activeKey, onJump }: CanvasSceneNavProps) {
  const { t } = useI18n();
  // A single (or zero) group carries no useful navigation signal — rendering
  // it would just be noise.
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
