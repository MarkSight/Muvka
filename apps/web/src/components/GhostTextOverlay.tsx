"use client";

import { useI18n } from "@/lib/i18n/provider";
import React, { useEffect } from "react";

export interface RewriteAnchorRect {
  top: number;
  left: number;
  bottom?: number;
  width?: number;
  height?: number;
}

export interface GhostTextOverlayProps {
  anchorRect: RewriteAnchorRect;
  suggestionText: string;
  onAccept: () => void;
  onReject: () => void;
  ariaLabel?: string;
}

export function GhostTextOverlay({
  anchorRect,
  suggestionText,
  onAccept,
  onReject,
  ariaLabel,
}: GhostTextOverlayProps) {
  const { t } = useI18n();
  useEffect(() => {
    if (suggestionText.length === 0) return undefined;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Tab") {
        event.preventDefault();
        onAccept();
      } else if (event.key === "Escape" || event.key === "Esc") {
        event.preventDefault();
        onReject();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onAccept, onReject, suggestionText]);

  if (suggestionText.length === 0) return null;

  const top = anchorRect.bottom ?? anchorRect.top + (anchorRect.height ?? 0);
  return (
    <output
      aria-label={ariaLabel ?? t.rewriteHistory}
      className="pointer-events-none absolute whitespace-pre-wrap text-zinc-500"
      style={{ left: anchorRect.left, top }}
    >
      {suggestionText}
    </output>
  );
}
