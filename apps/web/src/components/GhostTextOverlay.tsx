"use client";

/**
 * 改写建议的幽灵文本浮层：把候选文本以只读形式贴在选区下方，Tab 接受、Esc 拒绝。
 *
 * 数据通道：锚点矩形与建议文本都来自 props（锚点由调用方按选区测量），本组件不发请求。
 * 边界：建议的产生与写回归调用方（`MarkdownEditor` 的改写通路）；本组件只负责显示与两个按键出口。
 * 状态集合：`suggestionText` 为空时不渲染，也不挂键盘监听；非空时挂一个 window 级 keydown。
 * 响应式：绝对定位跟随锚点，随容器滚动；文本保留原空白并自动换行（`whitespace-pre-wrap`）。
 * 动画：无。 `pointer-events-none` 保证它不吞掉编辑器的点击。
 */

import { useI18n } from "@/lib/i18n/provider";
import React, { useEffect } from "react";

/** 选区锚点矩形，单位 px，来自 `getBoundingClientRect` 一类的测量。 */
export interface RewriteAnchorRect {
  top: number;
  left: number;
  /** 有 bottom 就直接贴底边，否则用 top + height 推算。 */
  bottom?: number;
  width?: number;
  height?: number;
}

/** 浮层入参：锚点、建议文本与两个出口；`ariaLabel` 缺省用字典里的改写历史文案。 */
export interface GhostTextOverlayProps {
  anchorRect: RewriteAnchorRect;
  suggestionText: string;
  onAccept: () => void;
  onReject: () => void;
  ariaLabel?: string;
}

/**
 * 渲染幽灵文本并接管 Tab/Esc。
 *
 * 监听挂在 window 上而不是浮层元素上——浮层本身 `pointer-events-none` 且不聚焦，收不到键盘事件。
 * 注意监听只在建议非空期间存在，卸载即移除。
 */
export function GhostTextOverlay({
  anchorRect,
  suggestionText,
  onAccept,
  onReject,
  ariaLabel,
}: GhostTextOverlayProps) {
  const { t } = useI18n();
  useEffect(() => {
    if (suggestionText.length === 0) return undefined;

    function handleKeyDown(event: KeyboardEvent) {
      // Tab 会被默认用于移焦点、Esc 会关掉其它浮层，所以两个都要 preventDefault；
      // 这里不区分修饰键，也不检查焦点位置。
      if (event.key === "Tab") {
        event.preventDefault();
        onAccept();
      } else if (event.key === "Escape" || event.key === "Esc") {
        event.preventDefault();
        onReject();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onAccept, onReject, suggestionText]);

  if (suggestionText.length === 0) return null;

  const top = anchorRect.bottom ?? anchorRect.top + (anchorRect.height ?? 0);
  return (
    <output
      aria-label={ariaLabel ?? t.rewriteHistory}
      className="pointer-events-none absolute whitespace-pre-wrap text-fg-subtle"
      style={{ left: anchorRect.left, top }}
    >
      {suggestionText}
    </output>
  );
}
