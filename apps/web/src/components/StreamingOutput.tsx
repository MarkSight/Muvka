"use client";

/**
 * 长文本生成过程的只读展示件：生成中徽标、光标、实时文本与逐条揭示的列表。
 *
 * UI owner：流式内容的排版呈现；流的订阅与状态归 `lib/client/generationStream.tsx`，本组件的 props
 * 就是那层传下来的切片（`text`/`items`），组件自己不订阅、不取数。
 * 数据通道：单条项目级 `EventSource` → 外部 store → `useGenerationStream(key)` → 页面 → 本组件。
 * 事件顺序为 `started → delta/item → done | error`；断线后 EventSource 自动重连，服务端重放一份
 * `snapshot`，所以这里的文本是「尽力而为」的实时回显，最终结果仍以数据库里的生成产物为准。
 * 渲染状态：缓冲区为空时只显示徽标，让用户知道已经开工、还没出第一个字。
 * 响应式：跟随容器宽度，无断点分支。
 * 动画：徽标与列表尾部用 `Loader2` 的 `animate-spin`，正文尾部用 `animate-pulse` 光标；
 * `globals.css` 的 `prefers-reduced-motion` 块未覆盖这两处，减少动态偏好下仍会动；纯装饰，不影响功能。
 */

import { Loader2 } from "lucide-react";
import React, { type ReactNode } from "react";
import { useI18n } from "../lib/i18n/provider";
import { MarkdownView } from "./MarkdownView";

/** 「生成中…」徽标。`label` 覆盖默认文案 `t.generating`，用于需要更具体措辞的入口。 */
export function StreamingBadge({ label }: { label?: string }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-1 text-xs text-accent">
      <Loader2 size={12} className="animate-spin" />
      {label ?? t.generating}
    </span>
  );
}

/** 追加在流式文本尾部的闪烁光标，用 `▍` 而不是插入符元素，避免影响选中与复制。 */
export function StreamingCaret() {
  return <span className="ml-0.5 inline-block w-1.5 animate-pulse text-accent">▍</span>;
}

/**
 * 流式长文本的只读视图：顶部徽标 + 正文 + 尾部光标；缓冲区为空时只留徽标。
 *
 * `plain` 为真时按原样输出（保留空白、不解析标题与链接）——散文与原始 JSON 用它，
 * 否则 markdown 解析会改掉排版，并把裸 URL 变成会跳出桌面壳的链接。
 * 只有确实是 markdown 的文档才关掉它。
 */
export function StreamingTextView({
  text,
  className,
  plain = false,
}: {
  text: string;
  className?: string;
  plain?: boolean;
}) {
  return (
    <div className={className}>
      <div className="mb-2">
        <StreamingBadge />
      </div>
      {text.trim() ? (
        plain ? (
          <p className="result-content whitespace-pre-wrap text-sm">
            {text}
            <StreamingCaret />
          </p>
        ) : (
          <div className="relative">
            <MarkdownView content={text} />
            <StreamingCaret />
          </div>
        )
      ) : null}
    </div>
  );
}

/**
 * 流式结构化列表的只读视图：`items` 里已校验的条目逐条揭示，末尾留一行「生成中」。
 *
 * 条目由调用方的 `renderItem` 决定怎么画（本组件不认识条目结构）；揭示顺序就是数组顺序。
 */
export function StreamingItemList({
  items,
  renderItem,
  className,
}: {
  items: unknown[];
  renderItem: (item: unknown, index: number) => ReactNode;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div className={className}>
      <div className="mb-2">
        <StreamingBadge />
      </div>
      <ul className="space-y-1">
        {items.map((item, index) => (
          // 流式条目没有稳定 id，用下标作 key，顺序即揭示顺序（只追加，不重排）。
          // biome-ignore lint/suspicious/noArrayIndexKey: append-only reveal list
          <li key={index} className="text-sm text-zinc-200">
            {renderItem(item, index)}
          </li>
        ))}
        <li className="flex items-center gap-1 text-xs text-zinc-500">
          <Loader2 size={11} className="animate-spin" />
          {t.generating}
        </li>
      </ul>
    </div>
  );
}
