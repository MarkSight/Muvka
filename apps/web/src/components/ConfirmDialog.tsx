"use client";

/**
 * 覆盖式确认对话框，以及把它包成 promise 的 `useConfirm`。
 *
 * 用途：给「会覆盖已有好内容」的重生成/删除类动作守一道门。首次生成不弹确认——调用方对首次运行直接
 * 跳过，只有确认过才继续。
 * 边界：只管一次「是/否」，不承载表单与输入；原生dialog负责模态、焦点圈定和关闭后恢复。
 * 状态集合：待决（显示对话框）、提交中（`pending` 置真，所有出口禁用）、无待决（不渲染）。
 * 响应式：弹层宽 `min(400px, calc(100vw - 32px))`，窄屏留 16px 边距。动画：无。
 */

import { useI18n } from "@/lib/i18n/provider";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useModalDialog } from "./useModalDialog";

/** 一次确认的文案与状态；`message` 必填，其余可省。 */
export interface ConfirmOptions {
  title?: string;
  message: string;
  /** 确认按钮文案；缺省用字典的通用确认文案。 */
  confirmLabel?: string;
  /** 为真时确认按钮用危险样式（删除类动作）。 */
  destructive?: boolean;
  /** 提交中：置真后取消/确认/遮罩全部禁用，防止半提交状态被关掉。 */
  pending?: boolean;
}

/** The callable half of `useConfirm`, kept as an overload pair so a bare
 * message still infers as text while an options object keeps its shape. */
export interface ConfirmFn {
  (message: string): Promise<boolean>;
  (options: ConfirmOptions): Promise<boolean>;
}

/**
 * 把确认对话框包成 promise：`confirm(...)` 返回的 promise 只在用户接受时 resolve true。
 *
 * 确认语义：点确认 resolve true；点取消、点遮罩、`pending` 期间不可关闭、宿主组件卸载都 resolve
 * false。同一时刻只允许一个待决确认——已有待决时再次调用立即 resolve false（丢弃新请求，不排队），
 * 避免调用方的 `await` 被后一个确认错配。卸载时主动 resolve false，调用方不会永久挂起。
 * 返回值里的 `dialog` 必须在组件树里渲染一次，且与 `confirm` 来自同一个 hook 实例。
 */
export function useConfirm() {
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const [pending, setPending] = useState<{
    options: ConfirmOptions;
    resolve: (ok: boolean) => void;
  } | null>(null);
  useEffect(
    () => () => {
      // 卸载时把待决的 promise 结掉，否则调用方的 await 永远不返回。
      const resolve = resolver.current;
      resolver.current = null;
      resolve?.(false);
    },
    [],
  );
  const confirm = useCallback((input: string | ConfirmOptions) => {
    // 只允许一个待决确认；后来者直接判否，不排队也不打断当前这个。
    if (resolver.current) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve;
      setPending({ options: typeof input === "string" ? { message: input } : input, resolve });
    });
  }, []) as ConfirmFn;
  const settle = (ok: boolean) => {
    // 先摘掉 ref 再 resolve：调用方在 resolve 之后立刻再次 confirm，不会撞上已结算的旧 resolver。
    const resolve = resolver.current;
    resolver.current = null;
    setPending(null);
    resolve?.(ok);
  };
  const dialog = pending ? (
    <ConfirmDialog
      {...pending.options}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  ) : null;
  return { confirm, dialog };
}

/**
 * 确认弹层本体：遮罩 + 标题 + 消息 + 取消/确认两个按钮。
 *
 * 取消出口有两个（取消按钮与整屏遮罩按钮），都走 `onCancel`；`pending` 为真时三者都禁用，只留提交
 * 完成后的自然关闭；Escape同样走受pending保护的取消出口。
 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  destructive = false,
  pending = false,
  onCancel,
  onConfirm,
}: {
  title?: string;
  message: string;
  confirmLabel?: string;
  destructive?: boolean;
  pending?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const actionLabel = confirmLabel ?? t.confirmAction;
  const titleId = useId();
  const messageId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useModalDialog(
    true,
    () => {
      if (!pending) onCancel();
    },
    cancelRef,
  );
  return (
    <dialog
      ref={dialogRef}
      aria-modal="true"
      aria-labelledby={title ? titleId : undefined}
      aria-label={title ? undefined : actionLabel}
      aria-describedby={messageId}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onCancel();
      }}
      className="fixed inset-0 z-modal !m-0 flex h-full max-h-none w-full max-w-none items-center justify-center border-0 bg-transparent p-6 backdrop:bg-transparent"
    >
      <button
        type="button"
        className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-modal)]"
        onClick={onCancel}
        disabled={pending}
        aria-label={t.cancel}
      />
      <div
        className="relative z-10 w-full space-y-5 rounded-xl border border-line bg-raised p-5 shadow-modal"
        style={{ maxWidth: "min(400px, calc(100vw - 32px))" }}
      >
        <div className="max-h-[60vh] space-y-3 overflow-y-auto">
          {title && (
            <h2 id={titleId} className="text-18 font-medium text-fg-heading">
              {title}
            </h2>
          )}
          <p id={messageId} className="whitespace-pre-wrap text-14 text-fg-muted">
            {message}
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            className="btn btn-outline"
            disabled={pending}
            onClick={onCancel}
          >
            {t.cancel}
          </button>
          <button
            type="button"
            className={destructive ? "btn btn-danger" : "btn"}
            disabled={pending}
            onClick={onConfirm}
          >
            {actionLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
