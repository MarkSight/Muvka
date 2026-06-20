"use client";

import { MarkdownView } from "@/components/MarkdownView";
import { useI18n } from "@/lib/i18n/provider";
import { Loader2 } from "lucide-react";
import type { ReactNode } from "react";

/** A small "生成中…" badge with a spinner, shown wherever output is streaming. */
export function StreamingBadge({ label }: { label?: string }) {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-1 text-xs text-accent">
      <Loader2 size={12} className="animate-spin" />
      {label ?? t.generating}
    </span>
  );
}

/** A blinking caret appended to live-streaming text. */
export function StreamingCaret() {
  return <span className="ml-0.5 inline-block w-1.5 animate-pulse text-accent">▍</span>;
}

/**
 * Read-only live view of streaming long text (with a trailing caret); an empty
 * buffer shows the badge alone so the user knows work has started before the
 * first token lands.
 *
 * `plain` renders the raw text verbatim (whitespace preserved, no link/heading
 * parsing) — use it for prose and raw JSON, where Markdown parsing would mangle
 * formatting and autolink bare URLs into links that escape the desktop shell.
 * Leave it off only for documents that are genuinely Markdown.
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
 * Read-only live list that reveals validated structured items one-by-one as a
 * JSON-array generation streams, with a trailing "still generating" row.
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
          // Streaming items have no stable id; index is the reveal order.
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
