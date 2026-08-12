"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { resolveMentionFeedback } from "@/lib/mentionResolutionFeedback";
import { useQuery } from "@tanstack/react-query";
import type { KeyboardEvent, ReactNode, SyntheticEvent, UIEvent } from "react";
import { useMemo, useRef, useState } from "react";

interface MentionAsset {
  id: string;
  type: string;
  name: string;
}

/** Matches one @[asset:TOKEN] mention; TOKEN may be an id (legacy) or a name. */
const MENTION_RE = /@\[asset:([^\]]+)\]/g;

/**
 * Render the raw value into a highlight backdrop: plain text is kept verbatim
 * (so it aligns with the transparent textarea on top, character-for-character)
 * while each @[asset:…] mention becomes a pill. The `@[asset:` / `]` syntax is
 * dimmed so the eye reads the name inside.
 */
function renderHighlighted(value: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let key = 0;
  MENTION_RE.lastIndex = 0;
  for (const match of value.matchAll(MENTION_RE)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(value.slice(last, start));
    const inner = match[1] ?? "";
    nodes.push(
      <mark key={`m${key++}`} className="rounded bg-accent/25 text-accent" style={{ padding: 0 }}>
        <span className="opacity-40">@[asset:</span>
        {inner}
        <span className="opacity-40">]</span>
      </mark>,
    );
    last = start + match[0].length;
  }
  if (last < value.length) nodes.push(value.slice(last));
  // A trailing newline is not rendered by the browser unless followed by content;
  // mirror the textarea by appending a zero-width space so heights stay in sync.
  nodes.push("​");
  return nodes;
}

export function MentionTextarea({
  projectId,
  value,
  onChange,
  className,
  placeholder,
  onKeyDown,
  onSelect,
  onKeyUp,
}: {
  projectId: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  placeholder?: string;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onSelect?: (event: SyntheticEvent<HTMLTextAreaElement>) => void;
  onKeyUp?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const assets = useQuery({
    queryKey: ["mention-assets", projectId],
    queryFn: () => api<{ assets: MentionAsset[] }>(`/api/projects/${projectId}/assets`),
  });
  const matches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return (assets.data?.assets ?? [])
      .filter((asset) => asset.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [assets.data, mentionQuery]);
  const feedback = useMemo(
    () =>
      assets.data
        ? resolveMentionFeedback(
            value,
            assets.data.assets.map((asset) => ({
              id: asset.id,
              name: asset.name,
              aliases: [],
            })),
          )
        : { recognized: [], unrecognized: [] },
    [assets.data, value],
  );

  function handleChange(next: string, caret: number) {
    onChange(next);
    const before = next.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at >= 0 && (at === 0 || /\s/.test(before[at - 1] ?? ""))) {
      const token = before.slice(at + 1);
      if (!token.includes("]") && !token.includes(" ")) {
        setMentionQuery(token);
        return;
      }
    }
    setMentionQuery(null);
  }

  function insert(asset: MentionAsset) {
    const el = ref.current;
    const caret = el?.selectionStart ?? value.length;
    const before = value.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    // Serialize the readable name when it's safe to embed (resolvers accept name
    // or id); fall back to the id if the name contains the closing bracket.
    const token = asset.name.includes("]") ? asset.id : asset.name;
    onChange(`${before.slice(0, at)}@[asset:${token}] ${value.slice(caret)}`);
    setMentionQuery(null);
    el?.focus();
  }

  // Keep the highlight backdrop scroll-locked to the textarea.
  function syncScroll(event: UIEvent<HTMLTextAreaElement>) {
    const el = backdropRef.current;
    if (!el) return;
    el.scrollTop = event.currentTarget.scrollTop;
    el.scrollLeft = event.currentTarget.scrollLeft;
  }

  return (
    <div className="relative">
      {matches.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 z-30 mb-1 overflow-hidden rounded-md border border-edge bg-panel shadow-lg">
          <p className="px-2 pt-1 text-[10px] uppercase tracking-wide text-zinc-600">
            {t.mentionHint}
          </p>
          {matches.map((asset) => (
            <button
              key={asset.id}
              type="button"
              className="flex w-full items-center gap-2 px-2 py-1 text-left text-xs text-zinc-300 hover:bg-accent/20"
              onClick={() => insert(asset)}
            >
              <span className="chip bg-zinc-800 text-zinc-500">{asset.type}</span>
              <span className="truncate">{asset.name}</span>
            </button>
          ))}
        </div>
      )}
      {/* A single box (the caller's `.input` chrome) holds two transparent,
          identically-padded overlays: a highlight backdrop and the textarea.
          Only the wrapper draws a border/background, so they can never diverge
          into two stacked boxes. */}
      <div className={`relative overflow-hidden focus-within:border-accent ${className ?? ""}`}>
        <div
          ref={backdropRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-2 text-current"
        >
          {renderHighlighted(value)}
        </div>
        <textarea
          ref={ref}
          className="absolute inset-0 h-full w-full resize-none bg-transparent px-3 py-2 text-transparent caret-zinc-100 outline-none placeholder:text-zinc-500"
          placeholder={placeholder}
          value={value}
          onChange={(event) => handleChange(event.target.value, event.target.selectionStart)}
          onKeyDown={onKeyDown}
          onSelect={onSelect}
          onKeyUp={onKeyUp}
          onScroll={syncScroll}
        />
      </div>
      {(feedback.recognized.length > 0 || feedback.unrecognized.length > 0) && (
        <div className="mt-1 flex flex-wrap gap-1" aria-live="polite">
          {feedback.recognized.map((mention) => (
            <span
              key={`${mention.start}:${mention.end}`}
              className="chip bg-emerald-400/10 text-emerald-200"
            >
              {t.mentionResolved}: {mention.label}
            </span>
          ))}
          {feedback.unrecognized.map((mention) => (
            <span
              key={`${mention.start}:${mention.end}`}
              className="chip bg-amber-400/10 text-amber-200"
            >
              {t.mentionUnresolved}: {mention.text}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
