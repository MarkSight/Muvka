"use client";

/**
 * 生成上下文面板的展示层：MEM 上下文、钉住的卡片与默认改写边界三段。
 *
 * 数据通道：`view` 由调用方从 `generationContextPanel` 的视图模型传入，本组件不发请求；面板显隐是受控的
 * （`visible` + `onVisibleChange`），段内三个开关是本地显示状态。
 * 边界：视图模型的构造与三态降级归 `generationContextPanel`，钉住卡片的渲染细节归
 * `PinnedContextCards`；本组件不改生成参数。
 * 状态集合：`visible=false` 时只渲染一个「显示上下文」按钮；MEM 的三态各对应一条文案，`ok` 时才列出条目。
 * 响应式：单列堆叠，无专有断点。动画：无（折叠只靠透明度，不移除内容）。
 * 已知取舍：段内开关只改透明度与按钮文案，不参与提交——本组件没有把选择交给调用方的通道。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { PinnedContextCards } from "./PinnedContextCards";
import type { GenerationContextView } from "./generationContextPanel";

/**
 * 渲染上下文面板。
 *
 * `visible` 为假时收敛成一个「显示上下文」按钮，由 `onVisibleChange(true)` 交回调用方展开；展开态下若给了
 * `onVisibleChange`，右上角提供收起入口。段内开关只在本地切换显示状态。
 */
export function GenerationContextPanel({
  view,
  visible = true,
  onVisibleChange,
}: {
  view: GenerationContextView;
  visible?: boolean;
  onVisibleChange?: (visible: boolean) => void;
}) {
  const { t } = useI18n();
  const [included, setIncluded] = React.useState({ mem: true, pinned: true, boundary: true });
  // 三个开关彼此独立，只影响对应段落的透明度与按钮文案。
  const toggle = (key: keyof typeof included) =>
    setIncluded((current) => ({ ...current, [key]: !current[key] }));
  if (!visible) {
    return (
      <button type="button" className="btn-ghost text-12" onClick={() => onVisibleChange?.(true)}>
        {t.contextVisible}
      </button>
    );
  }
  const memLabel =
    // 三态文案：取不到说不可用，取到但为空说空，有条目才说「已包含」。
    view.mem.status === "unavailable"
      ? t.contextUnavailable
      : view.mem.status === "empty"
        ? t.contextEmpty
        : t.contextVisible;
  const memItems = view.mem.status === "ok" ? view.mem.items : [];
  // 段级开关按钮；`aria-pressed` 表示该段当前是显示（true）还是淡出（false）。
  const toggleButton = (key: keyof typeof included) => (
    <button
      type="button"
      className="btn-ghost px-1 text-10"
      onClick={() => toggle(key)}
      aria-pressed={included[key]}
    >
      {included[key] ? t.contextVisible : t.contextHidden}
    </button>
  );
  return (
    <section
      className="space-y-3 rounded-xl border border-line bg-panel p-3"
      aria-label={t.pinnedContext}
    >
      <div className="flex items-center justify-between">
        <h2 className="text-14 font-medium">{t.pinnedContext}</h2>
        {onVisibleChange && (
          <button
            type="button"
            className="btn-ghost px-1 text-12"
            onClick={() => onVisibleChange(false)}
          >
            {t.contextHidden}
          </button>
        )}
      </div>
      <div className="rounded-lg border border-line p-2">
        <div className="flex items-center justify-between text-12 text-fg-subtle">
          <span>{memLabel}</span>
          {toggleButton("mem")}
        </div>
        {memItems.length > 0 && (
          <ul className={`mt-1 space-y-1 text-12 ${included.mem ? "" : "opacity-50"}`}>
            {memItems.map((item) => (
              <li key={JSON.stringify(item)} className="whitespace-pre-wrap text-fg-muted">
                {typeof item === "string" ? item : JSON.stringify(item)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="rounded-lg border border-line p-2">
        <div className="flex items-center justify-between">
          <span className="text-12 text-fg-subtle">{t.pinnedContext}</span>
          {toggleButton("pinned")}
        </div>
        <div className={included.pinned ? "" : "opacity-50"}>
          <PinnedContextCards
            cards={view.pinnedCards.status === "ok" ? view.pinnedCards.items : []}
          />
        </div>
      </div>
      <div className="flex items-center justify-between text-12 text-fg-subtle">
        <span>
          {view.defaultBoundary.includesChapterSummary ? t.chapterOutline : t.rewriteScopeParagraph}
        </span>
        {toggleButton("boundary")}
      </div>
    </section>
  );
}
