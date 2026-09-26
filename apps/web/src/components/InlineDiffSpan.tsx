"use client";

/**
 * 词级改写的行内前后对照：删除线显示原文、高亮显示新文，右侧跟接受/拒绝按钮。
 *
 * 数据通道：前后文本与两个回调都来自 props，本组件不发请求、不持有状态。
 * 边界：接受的写回、拒绝的丢弃与撤销归调用方（改写通路）；本组件只做展示与按钮回调。
 * 状态集合：无 loading / empty / error——无候选时整段不渲染由调用方决定。
 * 响应式：`inline-flex items-baseline`，随行内排版换行。动画：无。
 * a11y：容器 `aria-live="polite"`，按钮同时给可见文案与 `aria-label`。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/** 按钮文案覆盖；不传用字典的接受/拒绝文案。 */
export interface InlineDiffLabels {
  accept?: string;
  reject?: string;
}

/** 行内 diff 的入参：原文、新文与两个出口。 */
export interface InlineDiffSpanProps {
  before: string;
  after: string;
  onAccept: () => void;
  onReject: () => void;
  labels?: InlineDiffLabels;
}

/** 渲染一处改写对照；按钮文案优先用 labels，缺省回落到字典。 */
export function InlineDiffSpan({ before, after, onAccept, onReject, labels }: InlineDiffSpanProps) {
  const { t } = useI18n();
  const acceptLabel = labels?.accept ?? t.rewriteAccept;
  const rejectLabel = labels?.reject ?? t.rewriteReject;

  return (
    <span className="inline-flex items-baseline gap-1" aria-live="polite">
      <del className="text-[rgb(var(--mal-diff-del-fg))]/80">{before}</del>
      <mark className="rounded-mark bg-[rgb(var(--mal-diff-add-bg))] px-0.5 text-[rgb(var(--mal-diff-add-fg))]">
        {after}
      </mark>
      <span className="ml-1 inline-flex gap-1">
        <button
          type="button"
          className="btn-ghost text-xs"
          aria-label={acceptLabel}
          onClick={onAccept}
        >
          {acceptLabel}
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          aria-label={rejectLabel}
          onClick={onReject}
        >
          {rejectLabel}
        </button>
      </span>
    </span>
  );
}
