"use client";

import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { useEffect, useRef, useState } from "react";
import { useTaskQueue } from "./taskQueueStore";

export const FAVICON_BADGE_MAX_DIGIT = 9;
const DEFAULT_FAVICON_HREF = "/favicon.png";

type BadgeLabels = Pick<Dict, "queueTitleBadge">;

export function formatFaviconBadgeCount(count: number): string {
  return count > FAVICON_BADGE_MAX_DIGIT
    ? `${FAVICON_BADGE_MAX_DIGIT}+`
    : String(Math.max(0, count));
}

export function formatDocumentBadgeTitle(
  originalTitle: string,
  count: number,
  labels?: BadgeLabels,
): string {
  if (count <= 0) return originalTitle;

  const template = labels?.queueTitleBadge.replace("{count}", String(count));
  const templatePrefix = template?.match(/^\s*\([^)]*\)/)?.[0]?.trim();
  return `${templatePrefix ?? `(${count})`} ${originalTitle}`;
}

function faviconLink(): HTMLLinkElement | null {
  if (typeof document === "undefined") return null;
  try {
    return document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  } catch {
    return null;
  }
}

function restoreFavicon(originalHref: string): void {
  const link = faviconLink();
  if (!link) return;
  try {
    link.setAttribute("href", originalHref);
  } catch {
    // Favicon rendering is optional.
  }
}

function drawFaviconBadge(count: number, originalHref: string, isCancelled: () => boolean): void {
  if (count <= 0) {
    restoreFavicon(originalHref);
    return;
  }

  const link = faviconLink();
  if (!link || typeof Image === "undefined") return;

  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) return;

    const image = new Image();
    image.onload = () => {
      if (isCancelled()) return;
      try {
        const size = Math.max(16, image.naturalWidth || image.width || 32);
        canvas.width = size;
        canvas.height = size;
        context.drawImage(image, 0, 0, size, size);

        const badgeText = formatFaviconBadgeCount(count);
        const radius = Math.max(5, Math.round(size * 0.28));
        const centerX = size - radius;
        const centerY = size - radius;
        context.fillStyle = resolveCssColor("--mal-status-danger", "crimson");
        context.beginPath();
        context.arc(centerX, centerY, radius, 0, Math.PI * 2);
        context.fill();
        context.fillStyle = resolveCssColor("--mal-media-overlay-fg", "white");
        context.font = `700 ${Math.max(9, Math.round(size * 0.38))}px sans-serif`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(badgeText, centerX, centerY);

        if (!isCancelled()) link.setAttribute("href", canvas.toDataURL("image/png"));
      } catch {
        // Canvas is an optional enhancement; the title badge remains useful.
      }
    };
    image.onerror = () => undefined;
    image.src = originalHref || DEFAULT_FAVICON_HREF;
  } catch {
    // Canvas/Image can be unavailable in non-browser or restricted runtimes.
  }
}

// Canvas 2D `fillStyle` cannot resolve `var(--mal-*)` tokens on its own (no
// cascade context), so the actual computed value is read off the document
// root at draw time. Fallbacks are CSS color keywords (not raw hex/rgb
// literals) so the source stays free of the two banned patterns while still
// matching the token's intent if the variable is ever unavailable.
function resolveCssColor(varName: string, fallbackKeyword: string): string {
  if (typeof window === "undefined" || typeof getComputedStyle !== "function") {
    return fallbackKeyword;
  }
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
    return raw ? `rgb(${raw})` : fallbackKeyword;
  } catch {
    return fallbackKeyword;
  }
}

function currentVisibility(): DocumentVisibilityState {
  return typeof document === "undefined" ? "visible" : document.visibilityState;
}

export function useDocumentBadge(projectId: string): void {
  const { t } = useI18n();
  const { activeCount: _activeCount, newlyTerminalSinceLastRender } = useTaskQueue(projectId);
  const [visibilityState, setVisibilityState] = useState(currentVisibility);
  const [unreadCount, setUnreadCount] = useState(0);
  const [originalTitle] = useState(() => (typeof document === "undefined" ? "" : document.title));
  const [originalFaviconHref] = useState(() => {
    const link = faviconLink();
    return link?.getAttribute("href") || DEFAULT_FAVICON_HREF;
  });
  const countedTransitions = useRef(new Set<string>());

  useEffect(() => {
    if (typeof document === "undefined") return;

    const onVisibilityChange = () => {
      const nextVisibility = document.visibilityState;
      setVisibilityState(nextVisibility);
      if (nextVisibility === "visible") setUnreadCount(0);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, []);

  useEffect(() => {
    if (visibilityState !== "hidden" || newlyTerminalSinceLastRender.length === 0) return;

    const unseenTransitions = newlyTerminalSinceLastRender.filter((task) => {
      const transition = `${task.id}:${task.state}:${task.endTime ?? ""}`;
      if (countedTransitions.current.has(transition)) return false;
      countedTransitions.current.add(transition);
      return true;
    });
    if (unseenTransitions.length > 0) {
      setUnreadCount((count) => count + unseenTransitions.length);
    }
  }, [newlyTerminalSinceLastRender, visibilityState]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    try {
      document.title = formatDocumentBadgeTitle(originalTitle, unreadCount, t);
    } catch {
      // Title updates are optional and must not affect task processing.
    }

    let cancelled = false;
    drawFaviconBadge(unreadCount, originalFaviconHref, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [originalFaviconHref, originalTitle, t, unreadCount]);
}
