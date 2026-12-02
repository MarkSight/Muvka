"use client";

import { useI18n } from "@/lib/i18n/provider";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function useProductionFocus(focusedId: string | undefined, visible: boolean) {
  const targetRef = useRef<HTMLElement>(null);
  const handled = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusedId) {
      handled.current = undefined;
      return;
    }
    const target = targetRef.current;
    if (!visible || !target || handled.current === focusedId) return;
    handled.current = focusedId;
    target.focus({ preventScroll: true });
    target.scrollIntoView?.({
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
      block: "center",
    });
  }, [focusedId, visible]);
  return targetRef;
}

const PAGE_SIZE = 6;

export function useProductionPagination<T extends { id: string }>(rows: T[], focusedId?: string) {
  const [manual, setManual] = useState<{ page: number; focusedId?: string }>();
  const targetIndex = focusedId ? rows.findIndex((row) => row.id === focusedId) : -1;
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(
    totalPages,
    manual && manual.focusedId === focusedId
      ? manual.page
      : targetIndex < 0
        ? 1
        : Math.floor(targetIndex / PAGE_SIZE) + 1,
  );
  const start = (page - 1) * PAGE_SIZE;
  return {
    page,
    totalPages,
    items: rows.slice(start, start + PAGE_SIZE),
    setPage: (next: number) => setManual({ page: next, focusedId }),
  };
}

export function ProductionPagination({
  page,
  totalPages,
  setPage,
  label,
  top = false,
}: {
  page: number;
  totalPages: number;
  setPage: (page: number) => void;
  label: string;
  top?: boolean;
}) {
  const { t } = useI18n();
  const navRef = useRef<HTMLElement>(null);
  const change = (value: number) => {
    setPage(value);
    if (!top) {
      const topNav = navRef.current
        ?.closest(".production-media-stage")
        ?.querySelector<HTMLElement>('.production-pagination[data-position="top"]');
      topNav?.focus({ preventScroll: true });
      topNav?.scrollIntoView?.({ block: "start" });
    } else if (value === 1 || value === totalPages) {
      navRef.current?.focus({ preventScroll: true });
    }
  };
  return (
    <nav
      ref={navRef}
      className="production-pagination"
      aria-label={label}
      data-position={top ? "top" : "bottom"}
      tabIndex={top ? -1 : undefined}
    >
      <button
        type="button"
        className="btn btn-outline btn-xs"
        aria-label={t.previousPage}
        disabled={page === 1}
        onClick={() => change(page - 1)}
      >
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <span aria-live={top ? "polite" : undefined} className="tabular-nums">
        {page} / {totalPages}
      </span>
      <button
        type="button"
        className="btn btn-outline btn-xs"
        aria-label={t.nextPage}
        disabled={page === totalPages}
        onClick={() => change(page + 1)}
      >
        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </nav>
  );
}
