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
 * 通栏（`bleed`）：项目布局主区带 `p-3 sm:p-6` 内边距（`app/p/[projectId]/layout.tsx`），全窗工作台
 * 模板的工具行要顶到主区边缘，就由本组件统一加负外边距抵消；布局内边距若改，只改这里的常量。
 */
import { type ReactNode, useEffect, useRef } from "react";

/** 不算 CTA 的按钮变体：带任一个就是次要操作。 */
const NON_CTA_SELECTOR = ".btn-secondary, .btn-outline, .btn-ghost, .btn-danger";
/** 抵消项目布局主区 `p-3 sm:p-6` 内边距的负外边距；数值必须与 layout.tsx 保持一致。 */
const TOOLBAR_BLEED = "-mx-3 -mt-3 sm:-mx-6 sm:-mt-6";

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
  /** 为 true 时工具行顶到项目布局主区边缘（抵消 `p-3 sm:p-6`）；非项目布局的页面不要传。 */
  bleed?: boolean;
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
  bleed = false,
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

  const classes = ["toolbar", bleed ? TOOLBAR_BLEED : null, className ?? null]
    .filter(Boolean)
    .join(" ");
  return (
    <header className={classes} aria-label={ariaLabel}>
      <div className="studio-toolbar-heading flex items-center gap-4">
        <h1 className="page-title">{title}</h1>
        {children}
        {tabs}
      </div>
      {actions && (
        <div ref={actionsRef} className="studio-toolbar-actions flex items-center gap-2">
          {actions}
        </div>
      )}
    </header>
  );
}
