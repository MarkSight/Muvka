"use client";

import { useI18n } from "@/lib/i18n/provider";
import { GripHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { beginCanvasPointerSession } from "./canvasPointerSession";
import { DEFAULT_INSPECTOR_WIDTH, INSPECTOR_WIDTH_RANGE } from "./canvasViewModel";

const [MIN_WIDTH, MAX_WIDTH] = INSPECTOR_WIDTH_RANGE;
const KEYBOARD_STEP = 16;
export function clampInspectorWidth(value: number): number {
  return Math.min(
    MAX_WIDTH,
    Math.max(MIN_WIDTH, Number.isFinite(value) ? value : DEFAULT_INSPECTOR_WIDTH),
  );
}
export interface CanvasInspectorPanelProps {
  width: number;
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
  const session = useRef<(() => void) | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  useEffect(() => () => session.current?.(), []);
  const begin = (event: React.PointerEvent<HTMLElement>, resize: boolean) => {
    if (event.button !== 0) return;
    event.preventDefault();
    session.current?.();
    const panel = panelRef.current;
    const parent = panel?.parentElement;
    if (!panel || !parent) return;
    const rect = panel.getBoundingClientRect();
    const bounds = parent.getBoundingClientRect();
    const start = { x: event.clientX, y: event.clientY };
    if (resize) setPosition({ x: rect.left - bounds.left, y: rect.top - bounds.top });
    let latest = width;
    const finish = () => {
      if (resize) onWidthChange(latest);
    };
    session.current = beginCanvasPointerSession({
      target: event.currentTarget,
      pointerId: event.pointerId,
      onMove: (move) => {
        if (resize) {
          latest = clampInspectorWidth(width + move.clientX - start.x);
          panel.style.width = `${latest}px`;
        } else {
          setPosition({
            x: Math.max(
              0,
              Math.min(
                Math.max(0, bounds.width - rect.width),
                rect.left - bounds.left + move.clientX - start.x,
              ),
            ),
            y: Math.max(
              0,
              Math.min(
                Math.max(0, bounds.height - rect.height),
                rect.top - bounds.top + move.clientY - start.y,
              ),
            ),
          });
        }
      },
      onFinish: finish,
      onCancel: finish,
    });
  };
  return (
    <div
      ref={panelRef}
      data-testid="canvas-inspector-panel"
      className="absolute z-30 flex max-h-[calc(100%-1.5rem)] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl border border-line bg-raised shadow-drawer"
      style={{
        width,
        left: position
          ? Math.min(
              position.x,
              Math.max(0, (panelRef.current?.parentElement?.clientWidth ?? width) - width),
            )
          : undefined,
        right: position ? undefined : 12,
        top: position?.y ?? 12,
      }}
    >
      <button
        type="button"
        className="flex shrink-0 cursor-move touch-none items-center justify-center border-b border-line py-1 text-fg-subtle"
        aria-label={t.canvasMovePanel}
        onPointerDown={(event) => begin(event, false)}
      >
        <GripHorizontal size={16} />
      </button>
      <div className="min-h-0 flex-1 w-full overflow-y-auto">{children}</div>
      <div
        data-testid="canvas-inspector-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label={t.canvasInspectorResizeHandle}
        aria-valuenow={width}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        tabIndex={0}
        className="absolute right-0 top-6 z-10 h-[calc(100%-1.5rem)] w-1.5 cursor-col-resize touch-none hover:bg-accent-soft"
        onPointerDown={(event) => begin(event, true)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            onWidthChange(
              clampInspectorWidth(
                width + (event.key === "ArrowRight" ? KEYBOARD_STEP : -KEYBOARD_STEP),
              ),
            );
          }
        }}
        onDoubleClick={() => onWidthChange(DEFAULT_INSPECTOR_WIDTH)}
      />
    </div>
  );
}
