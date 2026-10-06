"use client";

/**
 * 单条反馈的渲染 owner：中性外壳 + 只给状态图标上语义色的 toast。
 *
 * 数据通道：`FeedbackStack` → 本组件；entry 由 `feedbackStore` 组装（合并后的 `count`、`dismissAt`）。
 * 边界：不判断 action 的语义、不执行任何反馈策略；`onAction` 由调用方实现（例如先跑 undo
 * registry 再按结果再发一条反馈，见 `feedbackUndoComposition.test.tsx`）。
 * 状态集合：没有 loading / empty；`count > 1` 时多一行 ×N，`action` 存在时多一个按钮。
 * 响应式：固定布局，窄屏由栈容器的宽度约束。动画：无（改色靠 class，不做入场动画）。
 */

import { findDiagnosticCode, knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import type { FeedbackEntry } from "@/lib/feedback/types";
import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/** 单条反馈的渲染入参；`entry` 的字段语义见 `lib/feedback/types.ts`。 */
interface FeedbackToastProps {
  entry: FeedbackEntry;
  /** 关闭请求；由栈转给 store 的 `dismiss`，组件不自行移除 entry。 */
  onDismiss: () => void;
}

/*
 * 视觉规范 §2.4/§5.8：toast 主体（背景、文字、边框、关闭按钮）保持中性，只有状态图标带语义色。
 * 早期版本用浅色专用的 `bg-*-50 text-*-950` 配对，在深色主题下渲染出浅底浅字的不可读 toast，
 * 所以 tone 映射现在只暴露着色后的图标类。
 */
const toneIconClasses = {
  success: "text-status-success-fg",
  info: "text-accent-fg",
  warning: "text-status-warning-fg",
  error: "text-status-danger-fg",
} as const;

/** 四种 tone 的图标字形；图标本身 `aria-hidden`，语义由消息文本表达，tone 另经 `data-feedback-tone` 供样式与测试区分。 */
const TONE_ICONS = {
  success: "✓",
  info: "i",
  warning: "!",
  error: "×",
} as const;

/**
 * 只翻译已登记的诊断码（含句中夹带的码）；没命中的文本一律原样，toast 文案常是调用方给的用户内容，
 * 不能套通用失败文案吞掉（与 `diagnosticReasonText` 的通用兜底不同，所以这里不用它）。
 */
function toastMessageText(message: string, t: Parameters<typeof knownDiagnosticCodeText>[1]) {
  const code = findDiagnosticCode(message);
  return (code ? knownDiagnosticCodeText(code, t) : null) ?? message;
}

/**
 * 渲染一条反馈。`entry.action` 的按钮点击后直接调用 `onAction`（可异步，结果不回写本组件）；
 * `onDismiss` 只报告关闭请求，真正的移除在 store。
 */
export function FeedbackToast({ entry, onDismiss }: FeedbackToastProps) {
  const { t } = useI18n();
  return (
    <article
      data-feedback-id={entry.id}
      data-feedback-tone={entry.tone}
      className="pointer-events-auto flex max-w-sm items-start gap-3 rounded-xl border border-line bg-raised px-4 py-3 shadow-menu"
    >
      <span
        aria-hidden="true"
        className={`mt-0.5 shrink-0 text-14 leading-none ${toneIconClasses[entry.tone]}`}
      >
        {TONE_ICONS[entry.tone]}
      </span>
      <div className="min-w-0 flex-1 text-13 text-fg">
        <p>{toastMessageText(entry.message, t)}</p>
        {entry.count > 1 ? (
          <span aria-label={`${entry.count} occurrences`}>×{entry.count}</span>
        ) : null}
        {entry.action ? (
          <button
            type="button"
            data-feedback-action-kind={entry.action.kind}
            className="btn-ghost btn-xs mt-2"
            onClick={() => {
              void entry.action?.onAction();
            }}
          >
            {entry.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        aria-label={t.feedbackDismiss}
        onClick={onDismiss}
        className="shrink-0 text-15 leading-none text-fg-muted hover:text-fg"
      >
        ×
      </button>
    </article>
  );
}
