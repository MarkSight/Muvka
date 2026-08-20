"use client";

import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useRef } from "react";
import { DEFAULT_INSPECTOR_WIDTH, INSPECTOR_WIDTH_RANGE } from "./canvasViewModel";

/*
 * Resizable outer shell around the existing (unmodified) Inspector content
 * (D-014). This component owns only the drag/keyboard resize interaction; it
 * never touches Inspector's internals and never calls a mutation itself.
 */

const [MIN_WIDTH, MAX_WIDTH] = INSPECTOR_WIDTH_RANGE;
const KEYBOARD_STEP = 16;

/** exported so the resize behavior is directly unit-testable without simulating pointer events */
export function clampInspectorWidth(value: number): number {
  return Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, value));
}
const clampWidth = clampInspectorWidth;

export interface CanvasInspectorPanelProps {
  width: number;
  /** called once per interaction (pointer up / keyboard step / double-click reset), not per pixel */
  onWidthChange: (width: number) => void;
  children: React.ReactNode;
}

export function CanvasInspectorPanel({
  width,
  onWidthChange,
  children,
}: CanvasInspectorPanelProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);

  const beginDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = width;
      const panel = panelRef.current;
      let latest = startWidth;
      let frame = 0;
      const paint = () => {
        frame = 0;
        if (panel) panel.style.width = `${latest}px`;
      };
      const onMove = (moveEvent: PointerEvent) => {
        // The handle sits on the left edge, so dragging left (negative dx) grows the panel.
        const dx = moveEvent.clientX - startX;
        latest = clampWidth(startWidth - dx);
        if (!frame) frame = requestAnimationFrame(paint);
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (frame) cancelAnimationFrame(frame);
        onWidthChange(latest);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [width, onWidthChange],
  );

  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onWidthChange(clampWidth(width + KEYBOARD_STEP));
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onWidthChange(clampWidth(width - KEYBOARD_STEP));
      }
    },
    [width, onWidthChange],
  );

  return (
    <div
      ref={panelRef}
      data-testid="canvas-inspector-panel"
      className="relative flex h-full shrink-0 flex-col overflow-hidden border-l border-edge bg-panel"
      style={{ width }}
    >
      <div
        data-testid="canvas-inspector-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label={t.canvasInspectorResizeHandle}
        aria-valuenow={width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        tabIndex={0}
        className="absolute left-0 top-0 z-10 h-full w-1.5 cursor-col-resize touch-none hover:bg-accent/40"
        onPointerDown={beginDrag}
        onKeyDown={onKeyDown}
        onDoubleClick={() => onWidthChange(DEFAULT_INSPECTOR_WIDTH)}
      />
      <div className="h-full w-full overflow-y-auto">{children}</div>
    </div>
  );
}
