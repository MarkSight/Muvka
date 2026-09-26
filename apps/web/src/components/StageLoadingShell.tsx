"use client";

/**
 * 舞台级加载占位构件：转圈加载条与带标题的首屏骨架。
 *
 * UI owner：并行加载的视觉占位；进入哪个状态、读到什么数据归各页面 owner。
 * 数据通道：只吃 props（`label`/`title`/`children`），不取数；`children` 由调用方决定放什么即时内容。
 * 响应式：宽度跟随容器，`className` 由调用方给（各页面用不同的最小高度）；无断点分支。
 * 动画：`animate-spin` 在 HTML 元素上做 transform；`globals.css` 的 `prefers-reduced-motion` 块
 * 没有覆盖它，减少动态偏好下仍会转；纯装饰，不影响功能。
 */
import type { ReactNode } from "react";

/** 转圈加载条。`label` 是要显示的文字（本组件不带 i18n），`className` 用来对齐调用方要求的最小高度。 */
export function LoadingPanel({
  label,
  className = "min-h-40",
}: {
  label: string;
  className?: string;
}) {
  return (
    <div className={`panel flex items-center justify-center text-14 text-fg-muted ${className}`}>
      <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-line border-t-accent" />
      <span className="ml-2">{label}</span>
    </div>
  );
}

/**
 * 首屏舞台骨架：标题 + 可选的即时内容 + 底部加载条。
 *
 * 用于「页面框架已可见、数据还没到」的过渡：`children` 放不依赖数据的控件（如标签条），
 * 加载条始终渲染在最后，表示主体内容仍在读。
 */
export function StageLoadingShell({
  title,
  loadingLabel,
  children,
}: {
  title: ReactNode;
  loadingLabel: string;
  children?: ReactNode;
}) {
  return (
    <div className="space-y-4">
      <h1 className="text-18 font-medium text-fg-heading">{title}</h1>
      {children}
      <LoadingPanel label={loadingLabel} />
    </div>
  );
}
