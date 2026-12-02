"use client";

import { useI18n } from "@/lib/i18n/provider";
import { ChevronDown, LayoutGrid, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

interface ProjectLink {
  id: string;
  label: string;
  href: string;
  icon: LucideIcon;
}

export function ProjectNavigation({
  pathname,
  stages,
  tools,
  onWarmup,
  status,
  children,
}: {
  pathname: string;
  stages: ProjectLink[];
  tools: ProjectLink[];
  onWarmup: (id: string) => void;
  status: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menu = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const strip = useRef<HTMLElement>(null);
  const isCurrent = (item: ProjectLink) =>
    pathname === item.href || pathname.startsWith(`${item.href}/`);
  const currentStage = stages.find(isCurrent)?.id;
  const currentTool = tools.find(isCurrent);

  useEffect(() => {
    const bar = strip.current;
    const selected = bar?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!bar || !selected) return;
    const reveal = () => {
      const viewport = bar.getBoundingClientRect();
      const item = selected.getBoundingClientRect();
      if (item.left < viewport.left) bar.scrollLeft += item.left - viewport.left;
      else if (item.right > viewport.right) bar.scrollLeft += item.right - viewport.right;
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [currentStage]);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent | FocusEvent) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const link = (item: ProjectLink) => (
    <Link
      key={item.href}
      href={item.href}
      aria-current={isCurrent(item) ? "page" : undefined}
      onFocus={() => onWarmup(item.id)}
      onMouseEnter={() => onWarmup(item.id)}
      onClick={() => setOpen(false)}
    >
      <item.icon size={16} aria-hidden="true" />
      <span>{item.label}</span>
    </Link>
  );

  return (
    <div className="project-navigation">
      <nav ref={strip} className="project-stage-strip" aria-label={t.studioProjectStages}>
        {stages.map(link)}
      </nav>
      <div className="project-nav-actions">
        {children}
        <div className="project-navigation-menu" ref={menu}>
          <button
            type="button"
            ref={trigger}
            className="project-utility"
            aria-expanded={open}
            aria-controls={menuId}
            aria-label={t.studioNavigationIndex}
            title={t.studioNavigationIndex}
            data-current-tool={!!currentTool}
            onClick={() => setOpen(!open)}
          >
            <LayoutGrid size={16} aria-hidden="true" />
            <span>{currentTool?.label ?? t.studioTools}</span>
            <ChevronDown size={12} aria-hidden="true" />
          </button>
          <div id={menuId} hidden={!open} className="project-menu-popover popover">
            <nav className="project-menu-stages" aria-label={t.studioProjectStages}>
              <h2>{t.studioProjectStages}</h2>
              <div>{stages.map(link)}</div>
            </nav>
            {tools.length > 0 && (
              <nav aria-label={t.studioTools}>
                <h2>{t.studioTools}</h2>
                <div>{tools.map(link)}</div>
              </nav>
            )}
            <div className="project-menu-status">{status}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
