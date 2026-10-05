"use client";

/**
 * 页面工具行：每个业务页顶部的唯一一条 48px 标题栏，左边标题加页内标签，右边页面级操作。
 *
 * UI owner：页面模板的工具行（§4.5 / §5.11）。外观由 globals.css 的 `.toolbar` / `.page-title`
 * 持有（高 48、下边 1px、左右内边距 24px），本组件只拼结构；页面不再各自手写顶栏。
 * 数据来源：无请求、无内部状态，标题、标签、操作都由宿主页面传入。
 * 状态集合：无 loading / error / empty 态；`tabs`、`actions`、`children` 缺省时对应位置不渲染。
 * 开发态守卫（D-032 一视图一 CTA）：`actions` 里非 secondary / outline / ghost / danger 的 `.btn`
 * 视为 CTA，超过一个就 `console.warn`；生产环境不统计，也不改变渲染结果。
 * 响应式：< 640px 左右内边距收窄为 16px（`px-4`），≥ 640px 为 24px；标题区与操作区各自 `flex`
 * 横排，不折行，窄屏的取舍交给宿主页面。动画：无。
 */
import { type ReactNode, useEffect, useRef } from "react";

/** 不算 CTA 的按钮变体：带任一个就是次要操作。 */
const NON_CTA_SELECTOR = ".btn-secondary, .btn-outline, .btn-ghost, .btn-danger";

export interface PageToolbarProps {
  /** 页面标题，唯一必填；用 `text-20` 渲染。 */
  title: string;
  /** 标题右侧的页内标签（`.tab` 一组）。 */
  tabs?: ReactNode;
  /** 右侧页面级操作；其中最多放一个 CTA。 */
  actions?: ReactNode;
  /** 紧跟标题的附加内容，如分集选择器，渲染在标签之前。 */
  children?: ReactNode;
  className?: string;
  ariaLabel?: string;
}

/**
 * 渲染页面工具行。
 *
 * 开发态每次渲染后检查 `actions` 容器：按钮数以 DOM 为准（含子组件渲染出的 `.btn`），
 * 所以包装过的按钮组件也会被计入。
 */
export function PageToolbar({
  title,
  tabs,
  actions,
  children,
  className,
  ariaLabel,
}: PageToolbarProps) {
  const actionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    const root = actionsRef.current;
    if (!root) return;
    const ctas = Array.from(root.querySelectorAll(".btn")).filter(
      (el) => !el.matches(NON_CTA_SELECTOR),
    );
    if (ctas.length > 1) {
      console.warn(
        `PageToolbar: more than one CTA in actions (${ctas.length}); keep one primary .btn and make the rest btn-secondary / btn-outline / btn-ghost (D-032).`,
      );
    }
  });

  return (
    <header className={className ? `toolbar ${className}` : "toolbar"} aria-label={ariaLabel}>
      <div className="flex items-center gap-4">
        <h1 className="page-title">{title}</h1>
        {children}
        {tabs}
      </div>
      {actions && (
        <div ref={actionsRef} className="flex items-center gap-2">
          {actions}
        </div>
      )}
    </header>
  );
}
