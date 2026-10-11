"use client";

/**
 * 任务表格行里的「重试」按钮（桌面表格用；窄屏与队列面板走 `QueueTaskCard`，两处共用 `retryPolicy`）。
 *
 * 文案与确认门：未发出的失败写「不扣费」并直接提交；可能已送达的失败先确认「可能重复生成」，确认前不提交。
 * 状态：`busy` 时禁用并转圈；样式随调用方的表格行，沿用 `btn-ghost btn-xs`，颜色全部来自语义 token。
 */

import { retryActionLabel, retryKindOf } from "@/lib/client/retryPolicy";
import { useI18n } from "@/lib/i18n/provider";
import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";
import { useRetryGuard } from "./useRetryGuard";

export function TaskRetryButton({
  failureReason,
  busy,
  disabled,
  onRetry,
  className = "btn-ghost btn-xs inline-flex items-center gap-1 whitespace-nowrap",
  idleIcon = null,
}: {
  failureReason: string | null | undefined;
  /** 本行的重试请求正在提交。 */
  busy: boolean;
  disabled: boolean;
  onRetry: () => void;
  /** 调用点自己的按钮样式（任务表格与阶段矩阵的密度不同）。 */
  className?: string;
  /** 非忙碌时显示的图标；忙碌时统一换成转圈。 */
  idleIcon?: ReactNode;
}) {
  const { t } = useI18n();
  const kind = retryKindOf(failureReason);
  const { guard, dialog } = useRetryGuard();
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled}
        onClick={() => {
          void guard(kind).then((ok) => {
            if (ok) onRetry();
          });
        }}
      >
        {busy ? <Loader2 size={11} className="animate-spin" /> : idleIcon}
        {retryActionLabel(kind, t)}
      </button>
      {dialog}
    </>
  );
}
