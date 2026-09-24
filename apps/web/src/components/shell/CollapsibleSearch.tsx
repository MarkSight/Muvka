"use client";

import { Search } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useSidebarSlot } from "./sidebarCollapse";

/**
 * Search slot helper for any AppSidebar host: the full field when expanded;
 * in the icon column an icon button that expands the sidebar and focuses the
 * field once it is back.
 */
export function CollapsibleSearch({ label, children }: { label: string; children: ReactNode }) {
  const { collapsed, expand } = useSidebarSlot();
  const [focusPending, setFocusPending] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (collapsed || !focusPending) return;
    wrapperRef.current?.querySelector<HTMLInputElement>("input")?.focus();
    setFocusPending(false);
  }, [collapsed, focusPending]);

  if (collapsed) {
    return (
      <button
        type="button"
        className="sidebar-item btn-ghost min-h-11 w-full justify-center px-0"
        aria-label={label}
        title={label}
        onClick={() => {
          setFocusPending(true);
          expand();
        }}
      >
        <Search size={16} aria-hidden="true" />
      </button>
    );
  }
  return <div ref={wrapperRef}>{children}</div>;
}
