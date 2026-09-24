"use client";

import { useI18n } from "@/lib/i18n/provider";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { SidebarCollapseContext, useSidebarCollapse } from "./sidebarCollapse";

// Six named slots for the sidebar
export interface AppSidebarProps {
  /** Top slot: brand logo + product name */
  brand: ReactNode;
  /** Primary action (e.g. "New session") */
  primaryAction: ReactNode;
  /** Search bar */
  search: ReactNode;
  /** Scrollable navigation content (session list, etc.) */
  navigation: ReactNode;
  /** Bottom section before account: connection status, etc. */
  status: ReactNode;
  /** Bottom-most section: account trigger with avatar/name/role */
  account: ReactNode;
  /** Optional className override */
  className?: string;
  /** Embedded shells own their grid width/height; standalone pages use viewport sizing. */
  layout?: "viewport" | "container";
  ariaLabel?: string;
  ariaHidden?: boolean;
  inert?: boolean;
  /** D-014: lets a drawer-mode parent move focus into/out of the panel. */
  panelRef?: Ref<HTMLElement>;
  /**
   * 2026-09-24 unified collapse (sidebarCollapse.ts is the single owner): the
   * sidebar can shrink to one icon column. Hosts that show it as a drawer
   * (mobile) pass `false` — a drawer is always the full list.
   */
  collapsible?: boolean;
}

/**
 * Shared Codex-style left sidebar — and the ONE owner of the collapse
 * behaviour for every page that hosts it. Collapsed, the aside is a 64px icon
 * column: `[data-rail-collapsible]` labels hide (globals.css), and slot
 * content reads `useSidebarSlot()` to render its compact form (icon buttons,
 * monograms, avatar only).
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
  const collapsed = collapsible && state.collapsed;
  const sizing =
    layout === "viewport"
      ? collapsed
        ? "h-screen w-16"
        : "h-screen w-52 lg:w-60"
      : "h-full w-full";
  const pad = collapsed ? "px-2" : "px-3";

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      className={`app-sidebar flex ${sizing} shrink-0 flex-col ${collapsed ? "overflow-visible" : "overflow-hidden"} border-r border-edge bg-panel ${className ?? ""}`}
      data-testid="app-sidebar"
      data-sidebar-collapsed={collapsed ? "true" : "false"}
      aria-label={ariaLabel}
      aria-hidden={ariaHidden}
      inert={inert}
    >
      <SidebarCollapseContext.Provider value={{ ...state, collapsed }}>
        {/* Brand + collapse toggle */}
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

        {/* Primary action */}
        <div className={`shrink-0 ${pad} pb-2`} data-testid="sidebar-primary-action">
          {primaryAction}
        </div>

        {/* Search */}
        <div className={`shrink-0 ${pad} pb-2`} data-testid="sidebar-search">
          {search}
        </div>

        {/* Scrollable navigation */}
        <div className={`flex-1 overflow-y-auto ${pad}`} data-testid="sidebar-navigation">
          {navigation}
        </div>

        {/* Status (connection light, etc.) */}
        <div className={`shrink-0 border-t border-edge ${pad} py-2`} data-testid="sidebar-status">
          {status}
        </div>

        {/* Account trigger */}
        <div className={`shrink-0 border-t border-edge ${pad} py-2`} data-testid="sidebar-account">
          {account}
        </div>
      </SidebarCollapseContext.Provider>
    </aside>
  );
}
