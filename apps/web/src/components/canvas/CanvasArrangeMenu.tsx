/**
 * 画布选区排列菜单（D-1105）。
 *
 * 约束与原因：
 * 1. 位于多选工具条，提供对齐（6项）、分布（2项）、排布（3项）三组操作；
 * 2. 数量门禁与可用性统一由 `arrangeAvailability` 裁决；
 * 3. 不可用项置灰，并以 title 提示最低所需节点数；
 * 4. 遵守轻浮层与设计规范，Dark / Light 均只用语义 token。
 */
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import {
  AlignCenter,
  AlignEndHorizontal,
  AlignHorizontalDistributeCenter,
  AlignHorizontalSpaceBetween,
  AlignJustify,
  AlignLeft,
  AlignRight,
  AlignStartHorizontal,
  AlignVerticalDistributeCenter,
  AlignVerticalSpaceBetween,
  Columns,
  Grid,
  LayoutGrid,
  Rows,
} from "lucide-react";
import type React from "react";
import { useEffect, useRef, useState } from "react";
import { type ArrangeOp, arrangeAvailability } from "./canvasSelectionArrange";

export interface CanvasArrangeMenuProps {
  selectedCount: number;
  onArrange: (op: ArrangeOp) => void;
  disabled?: boolean;
}

interface ArrangeOption {
  op: ArrangeOp;
  labelKey:
    | "canvasAlignLeft"
    | "canvasAlignCenter"
    | "canvasAlignRight"
    | "canvasAlignTop"
    | "canvasAlignMiddle"
    | "canvasAlignBottom"
    | "canvasDistributeHorizontal"
    | "canvasDistributeVertical"
    | "canvasArrangeRow"
    | "canvasArrangeColumn"
    | "canvasArrangeGrid";
  icon: React.ComponentType<{ size?: number; className?: string }>;
  requiredCount: number;
}

const ALIGN_OPTIONS: ArrangeOption[] = [
  { op: "align_left", labelKey: "canvasAlignLeft", icon: AlignLeft, requiredCount: 2 },
  { op: "align_center", labelKey: "canvasAlignCenter", icon: AlignCenter, requiredCount: 2 },
  { op: "align_right", labelKey: "canvasAlignRight", icon: AlignRight, requiredCount: 2 },
  { op: "align_top", labelKey: "canvasAlignTop", icon: AlignStartHorizontal, requiredCount: 2 },
  { op: "align_middle", labelKey: "canvasAlignMiddle", icon: AlignJustify, requiredCount: 2 },
  { op: "align_bottom", labelKey: "canvasAlignBottom", icon: AlignEndHorizontal, requiredCount: 2 },
];

const DISTRIBUTE_OPTIONS: ArrangeOption[] = [
  {
    op: "distribute_horizontal",
    labelKey: "canvasDistributeHorizontal",
    icon: AlignHorizontalDistributeCenter,
    requiredCount: 3,
  },
  {
    op: "distribute_vertical",
    labelKey: "canvasDistributeVertical",
    icon: AlignVerticalDistributeCenter,
    requiredCount: 3,
  },
];

const ARRANGE_OPTIONS: ArrangeOption[] = [
  { op: "row", labelKey: "canvasArrangeRow", icon: Rows, requiredCount: 2 },
  { op: "column", labelKey: "canvasArrangeColumn", icon: Columns, requiredCount: 2 },
  { op: "grid", labelKey: "canvasArrangeGrid", icon: Grid, requiredCount: 2 },
];

export function CanvasArrangeMenu({
  selectedCount,
  onArrange,
  disabled = false,
}: CanvasArrangeMenuProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const renderGroup = (options: ArrangeOption[]) => (
    <div className="flex flex-col gap-0.5">
      {options.map((item) => {
        const available = arrangeAvailability(selectedCount, item.op);
        const Icon = item.icon;
        const title = available
          ? undefined
          : interpolateMessage(t.canvasArrangeNeedsMore, { count: String(item.requiredCount) });

        return (
          <button
            key={item.op}
            type="button"
            data-testid={`arrange-op-${item.op}`}
            disabled={!available}
            title={title}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-12 text-fg hover:bg-hover disabled:pointer-events-none disabled:opacity-40"
            onClick={() => {
              onArrange(item.op);
              setOpen(false);
            }}
          >
            <Icon size={14} className="shrink-0 text-fg-subtle" />
            <span className="truncate">{t[item.labelKey]}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div ref={containerRef} className="relative inline-block">
      <button
        type="button"
        data-testid="canvas-arrange-menu-trigger"
        aria-label={t.canvasArrangeMenu}
        title={t.canvasArrangeMenu}
        aria-expanded={open}
        disabled={disabled}
        className="btn-ghost btn-sm bg-panel flex items-center gap-1.5 px-2 py-1.5 text-12"
        onClick={() => setOpen((prev) => !prev)}
      >
        <LayoutGrid size={14} />
        <span>{t.canvasArrangeMenu}</span>
      </button>

      {open && (
        <div
          data-testid="canvas-arrange-menu-content"
          role="menu"
          className="absolute left-0 top-full z-30 mt-1 min-w-[190px] rounded-xl border border-line bg-raised p-1.5 shadow-menu text-body animate-in fade-in zoom-in-95"
        >
          {renderGroup(ALIGN_OPTIONS)}
          <div className="my-1 h-px bg-line" />
          {renderGroup(DISTRIBUTE_OPTIONS)}
          <div className="my-1 h-px bg-line" />
          {renderGroup(ARRANGE_OPTIONS)}
        </div>
      )}
    </div>
  );
}
