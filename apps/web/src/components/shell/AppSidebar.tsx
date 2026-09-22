"use client";

import type { ReactNode, Ref } from "react";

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
}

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
  } = props;
  const sizing = layout === "viewport" ? "h-screen w-52 lg:w-60" : "h-full w-full";

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      className={`flex ${sizing} shrink-0 flex-col overflow-hidden border-r border-edge bg-panel ${className ?? ""}`}
      data-testid="app-sidebar"
      aria-label={ariaLabel}
      aria-hidden={ariaHidden}
      inert={inert}
    >
      {/* Brand */}
      <div className="shrink-0 p-3 pb-2" data-testid="sidebar-brand">
        {brand}
      </div>

      {/* Primary action */}
      <div className="shrink-0 px-3 pb-2" data-testid="sidebar-primary-action">
        {primaryAction}
      </div>

      {/* Search */}
      <div className="shrink-0 px-3 pb-2" data-testid="sidebar-search">
        {search}
      </div>

      {/* Scrollable navigation */}
      <div className="flex-1 overflow-y-auto px-3" data-testid="sidebar-navigation">
        {navigation}
      </div>

      {/* Status (connection light, etc.) */}
      <div className="shrink-0 border-t border-edge px-3 py-2" data-testid="sidebar-status">
        {status}
      </div>

      {/* Account trigger */}
      <div className="shrink-0 border-t border-edge px-3 py-2" data-testid="sidebar-account">
        {account}
      </div>
    </aside>
  );
}
