"use client";

/**
 * 表单对话框外壳（DESIGN §5.6：带表单 460 / 多段表单 600）：原生 `<dialog>` 模态、标题、内边距与遮罩。
 *
 * 数据通道：调用方给标题与表单内容，关闭统一走 `onClose`；`useModalDialog` 把原生 `close`（Esc、遮罩）
 * 桥回 `onClose`，取消按钮与 Esc 走同一条路径。本组件不持有表单状态，也不提交任何请求。
 * 响应式：宽度用 `min(<width>px, calc(100vw - 32px))`，窄屏左右各留 16px；表单字段自行决定是否分栏。
 * 动画：无。
 */
import { useModalDialog } from "@/components/useModalDialog";
import type { ReactNode } from "react";

export function FormDialog({
  title,
  onClose,
  width = 460,
  children,
}: {
  title: string;
  onClose: () => void;
  /** 对话框最大宽度（px）：带表单 460，多段表单 600。 */
  width?: 460 | 600;
  children: ReactNode;
}) {
  const dialogRef = useModalDialog(true, onClose);
  return (
    <dialog
      ref={dialogRef}
      onCancel={onClose}
      aria-label={title}
      className="relative z-10 m-auto max-h-[85dvh] w-full space-y-4 overflow-y-auto rounded-xl border border-line bg-raised p-5 shadow-modal backdrop:bg-[var(--mal-overlay-modal)]"
      style={{ maxWidth: `min(${width}px, calc(100vw - 32px))` }}
    >
      <h2 className="text-18 font-medium text-fg-heading">{title}</h2>
      {children}
    </dialog>
  );
}
