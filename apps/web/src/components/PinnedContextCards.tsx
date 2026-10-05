"use client";

/**
 * 生成上下文面板里的「固定上下文」卡片区：列出已固定条目，并可按关键词搜索新条目固定。
 *
 * UI owner：卡片列表与搜索输入的呈现；固定与移除的实际写入由调用方（生成上下文面板）负责。
 * 数据通道：`cards` 取自 `GenerationContextView.pinnedCards.items`，本组件只读 props，不发请求、不缓存。
 * 渲染状态：`cards` 为空显示 `t.contextEmpty`，整块不隐藏（要让用户看到上下文里没有固定项）。
 * 响应式：单列流式布局，无断点分支；无动画。
 */
import { useI18n } from "@/lib/i18n/provider";
import React from "react";
import { useState } from "react";
import type { PinnedCard } from "./generationContextPanel";

/**
 * 渲染卡片区。
 *
 * 两个回调都可省略：没有 `onSearchAndPin` 时不渲染搜索行，没有 `onRemove` 时不渲染移除按钮，
 * 用户看到的仍是同一份上下文列表。
 */
export function PinnedContextCards({
  cards,
  onRemove,
  onSearchAndPin,
}: {
  cards: PinnedCard[];
  onRemove?: (id: string) => void;
  onSearchAndPin?: (query: string) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  /** 提交搜索词；空白输入不提交，提交后立刻清空输入框（结果由父组件的查询异步返回）。 */
  const pin = () => {
    const value = query.trim();
    if (!value || !onSearchAndPin) return;
    onSearchAndPin(value);
    setQuery("");
  };
  return (
    <section className="space-y-1" aria-label={t.pinnedContext}>
      <h3 className="text-12 font-medium text-fg-muted">{t.pinnedContext}</h3>
      {onSearchAndPin && (
        <div className="flex gap-1">
          <input
            className="input min-w-0 flex-1 px-2 py-1 text-12"
            value={query}
            placeholder={t.pinSearchPlaceholder}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                pin();
              }
            }}
          />
          <button
            type="button"
            className="btn-ghost px-2 text-12"
            onClick={pin}
            disabled={!query.trim()}
          >
            {t.pinSearchAdd}
          </button>
        </div>
      )}
      {cards.length === 0 ? (
        <p className="text-12 text-fg-subtle">{t.contextEmpty}</p>
      ) : (
        cards.map((card) => (
          <div
            key={card.id}
            className="flex items-center gap-2 rounded-lg border border-line px-2 py-1 text-12"
          >
            <span className="min-w-0 flex-1 truncate">{card.label}</span>
            {onRemove && (
              <button
                type="button"
                className="btn-ghost px-1"
                onClick={() => onRemove(card.id)}
                aria-label={t.delete}
              >
                ×
              </button>
            )}
          </div>
        ))
      )}
    </section>
  );
}
