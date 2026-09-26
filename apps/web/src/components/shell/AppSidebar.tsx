"use client";

/**
 * 共享的左侧侧栏：布局与折叠的 owner，各宿主只负责往六个插槽里塞内容。
 *
 * 数据来源：无请求。折叠状态来自 `useSidebarCollapse`（`sidebarCollapse.ts` 是唯一 owner），
 * 宿主栅格用同一个 hook 才能与侧栏同步；本组件只负责渲染 `data-sidebar-collapsed` 与宽度。
 * 折叠后是 64px（`w-16`）图标列：`[data-rail-collapsible]` 标记的标签由 globals.css 隐藏，
 * 插槽内容通过 `useSidebarSlot()` 自己渲染紧凑形态。
 * 响应式：折叠与否由 `sidebarCollapse.ts` 的断点决定——< 768px 永不折叠（首页这类宿主此时把它当抽屉，
 * 并传 `collapsible={false}`），768～1279px 且偏好为 `auto` 时折叠，≥ 1280px 默认展开。
 * 展开宽度 `w-52`，≥1024px（`lg`）起 `w-60`。
 * 边界：折叠按钮只在 `collapsible` 为真时渲染；抽屉的显示/隐藏、焦点与 scrim 由宿主负责。
 */

import { useI18n } from "@/lib/i18n/provider";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { SidebarCollapseContext, useSidebarCollapse } from "./sidebarCollapse";

/** 侧栏的六个具名插槽：插槽顺序就是渲染顺序，宿主只填内容。 */
export interface AppSidebarProps {
  /** 顶部：品牌标识加产品名。 */
  brand: ReactNode;
  /** 主操作（如「新建会话」）。 */
  primaryAction: ReactNode;
  /** 搜索栏；折叠态要自备紧凑形态，用 `CollapsibleSearch` 即可。 */
  search: ReactNode;
  /** 可滚动的导航内容（会话列表等）。 */
  navigation: ReactNode;
  /** 账户之前的底部区块：连接状态等。 */
  status: ReactNode;
  /** 最底部：带头像/名字/角色的账户入口。 */
  account: ReactNode;
  /** 追加的 className，宿主用它挂自己的类（如 `creation-rail`）。 */
  className?: string;
  /** 嵌在宿主栅格里的页面用 `container`（宽高由栅格给）；独立页面用 `viewport`。 */
  layout?: "viewport" | "container";
  ariaLabel?: string;
  ariaHidden?: boolean;
  inert?: boolean;
  /** D-014：抽屉宿主用它把焦点移进/移出面板。 */
  panelRef?: Ref<HTMLElement>;
  /**
   * 2026-09-24 统一折叠（`sidebarCollapse.ts` 是唯一 owner）：为真时侧栏可以缩成单图标列。
   * 以抽屉形态展示的宿主（移动端）传 `false`——抽屉永远显示完整列表。
   */
  collapsible?: boolean;
}

/**
 * 共享的左侧侧栏——同时是所有宿主页面折叠行为的唯一 owner。
 * 折叠后 aside 是 64px 图标列：`[data-rail-collapsible]` 标记的标签隐藏（globals.css），
 * 插槽内容读 `useSidebarSlot()` 渲染紧凑形态（图标按钮、字母缩写、只留头像）。
 */
export function AppSidebar(props: AppSidebarProps) {
  const {
    brand,
    primaryAction,
    search,
    navigation,
    status,
    account,
    className,
    layout = "viewport",
    ariaLabel,
    ariaHidden,
    inert,
    panelRef,
    collapsible = true,
  } = props;
  const { t } = useI18n();
  const state = useSidebarCollapse();
  // 抽屉宿主把 collapsible 传 false：状态照常订阅，但折叠结果不外显。
  const collapsed = collapsible && state.collapsed;
  const sizing =
    // viewport 布局按视口高度给整列宽高（flex 行里用容器高度会把 <main> 挤出屏幕）；
    // container 布局把宽高交给宿主的栅格。
    layout === "viewport"
      ? collapsed
        ? "h-screen w-16"
        : "h-screen w-52 lg:w-60"
      : "h-full w-full";
  // 折叠列只有 64px 宽，溢出必须可见：账户弹层（`w-56`）从这一列向左展开，`overflow-hidden` 会把它裁掉。
  const pad = collapsed ? "px-2" : "px-3";

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      className={`app-sidebar flex ${sizing} shrink-0 flex-col ${collapsed ? "overflow-visible" : "overflow-hidden"} border-r border-line bg-panel ${className ?? ""}`}
      data-testid="app-sidebar"
      data-sidebar-collapsed={collapsed ? "true" : "false"}
      aria-label={ariaLabel}
      aria-hidden={ariaHidden}
      inert={inert}
    >
      <SidebarCollapseContext.Provider value={{ ...state, collapsed }}>
        {/* 品牌区与折叠开关；折叠态改成竖向、按钮单独一行 */}
        <div
          className={`flex shrink-0 gap-1 ${collapsed ? "flex-col items-center px-2 pt-3 pb-2" : "items-center p-3 pb-2"}`}
          data-testid="sidebar-brand"
        >
          <div className={collapsed ? "flex justify-center" : "min-w-0 flex-1"}>{brand}</div>
          {collapsible && (
            <button
              type="button"
              className="app-sidebar-toggle"
              aria-label={collapsed ? t.sidebarExpand : t.sidebarCollapse}
              title={collapsed ? t.sidebarExpand : t.sidebarCollapse}
              aria-expanded={!collapsed}
              onClick={state.toggle}
            >
              {collapsed ? (
                <PanelLeftOpen size={16} aria-hidden="true" />
              ) : (
                <PanelLeftClose size={16} aria-hidden="true" />
              )}
            </button>
          )}
        </div>

        {/* 主操作 */}
        <div className={`shrink-0 ${pad} pb-2`} data-testid="sidebar-primary-action">
          {primaryAction}
        </div>

        {/* 搜索 */}
        <div className={`shrink-0 ${pad} pb-2`} data-testid="sidebar-search">
          {search}
        </div>

        {/* 可滚动导航区：只有这一段吃掉剩余高度 */}
        <div className={`flex-1 overflow-y-auto ${pad}`} data-testid="sidebar-navigation">
          {navigation}
        </div>

        {/* 状态区（连接指示灯等） */}
        <div className={`shrink-0 border-t border-line ${pad} py-2`} data-testid="sidebar-status">
          {status}
        </div>

        {/* 账户入口 */}
        <div className={`shrink-0 border-t border-line ${pad} py-2`} data-testid="sidebar-account">
          {account}
        </div>
      </SidebarCollapseContext.Provider>
    </aside>
  );
}
