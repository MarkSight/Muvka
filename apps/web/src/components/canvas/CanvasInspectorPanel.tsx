"use client";

/**
 * 画布检查器面板：可移动、可调宽的右侧浮层，内部内容由调用方传入。
 *
 * 数据通道：宽度与内容都受控（`width`、`onWidthChange`、`children`），本组件不发请求；
 *   拖动后的位置只是本地状态，不写库、刷新即回默认停靠。
 * 边界：只管浮层容器与两种拖拽（移动、改宽）；节点详情由调用方渲染。
 * 状态：没有 loading/error；`position` 为 null 表示还没拖动过，此时靠右停靠。
 * 响应式：不分档；用 `max-h-[calc(100%-1.5rem)]`、`max-w-[calc(100%-1.5rem)]` 限制尺寸，窄屏不溢出父容器。
 * 动画：拖动期间直接写 `style`，不做过渡动画（跟手优先）。
 * 不变量：被 `CanvasVisualContract.test.tsx` 与 `InfiniteCanvasWaterfall.test.ts` 按源码文本扫描——
 *   源码不得出现带尺寸后缀的 shadow 或任意值 shadow；以 import 开头的行不得出现 query 层。
 *   宽度上下限来自 `canvasViewModel.ts` 的 `INSPECTOR_WIDTH_RANGE`，本文件不另定数值。
 */
import { useI18n } from "@/lib/i18n/provider";
import { GripHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { beginCanvasPointerSession } from "./canvasPointerSession";
import { DEFAULT_INSPECTOR_WIDTH, INSPECTOR_WIDTH_RANGE } from "./canvasViewModel";

/** 面板宽度的下上限（px），从 view model 的区间解出来，键盘与拖拽共用。 */
const [MIN_WIDTH, MAX_WIDTH] = INSPECTOR_WIDTH_RANGE;
/** 方向键每按一次改变的宽度（px）。 */
const KEYBOARD_STEP = 16;

/** 把宽度夹到 `INSPECTOR_WIDTH_RANGE`；非有限数退回默认宽度，避免 NaN 把面板撑没了。 */
export function clampInspectorWidth(value: number): number {
  return Math.min(
    MAX_WIDTH,
    Math.max(MIN_WIDTH, Number.isFinite(value) ? value : DEFAULT_INSPECTOR_WIDTH),
  );
}

/** 面板 props：宽度受控，内容原样渲染在可滚动区里。 */
export interface CanvasInspectorPanelProps {
  width: number;
  onWidthChange: (width: number) => void;
  children: React.ReactNode;
}

/**
 * 渲染面板：顶部把手拖动整体位置，右侧分隔条拖动改宽（也可用左右方向键，双击复位）。
 *
 * 改宽只在松手/取消时提交给 `onWidthChange`，拖动过程直接改 DOM 宽度作为即时反馈；
 * 移动把手的落点夹在父容器内，保证面板不会被拖出可视区。
 */
export function CanvasInspectorPanel({
  width,
  onWidthChange,
  children,
}: CanvasInspectorPanelProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const session = useRef<(() => void) | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
  // 卸载时结束未完成的指针会话，避免监听挂在已移除的节点上。
  useEffect(() => () => session.current?.(), []);
  /**
   * 开始一次拖动：`resize` 为真改宽度，否则改位置。
   *
   * 只响应鼠标主键；开始新会话前先取消旧会话；改宽时先把「靠右停靠」转成绝对位置，
   * 否则面板会随着宽度变化左右移动。
   */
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
          // 拖动中只改 DOM 宽度，松手才提交；latest 记住最终值。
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
        // 渲染时再夹一次 left：父容器变小后，之前拖动记下的位置仍可能把面板顶出边界。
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
          // 键盘改宽与拖拽共用同一套上下限；双击分隔条复位到默认宽度。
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
