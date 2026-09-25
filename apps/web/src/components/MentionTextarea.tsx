"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { resolveMentionFeedback } from "@/lib/mentionResolutionFeedback";
import { parseAssetMentions } from "@markartland/shared";
import { useQuery } from "@tanstack/react-query";
import type { KeyboardEvent, ReactNode, SyntheticEvent, UIEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { MentionParseFeedback, type MentionParseResult } from "./MentionParseFeedback";

interface MentionAsset {
  id: string;
  type: string;
  name: string;
}

export interface MentionTextareaCatalogItem {
  id: string;
  type: string;
  name: string;
}

/** Matches one @[asset:TOKEN] mention; TOKEN may be an id (legacy) or a name. */
const MENTION_RE = /@\[asset:([^\]]+)\]/g;
/** D-013: a bare @word that is NOT part of a structured @[asset:…] mention. */
const BARE_MENTION_RE = /@([^\s\[\]]{1,20})/g;

/** D-013: bare `@词` fragments outside any structured mention range. */
export function extractBareMentions(text: string): string[] {
  if (!text || !text.includes("@")) return [];
  const covered: Array<[number, number]> = [];
  for (const match of text.matchAll(MENTION_RE)) {
    const start = match.index ?? 0;
    covered.push([start, start + match[0].length]);
  }
  const bare: string[] = [];
  for (const match of text.matchAll(BARE_MENTION_RE)) {
    const start = match.index ?? 0;
    if (covered.some(([s, e]) => start >= s && start < e)) continue;
    const token = match[1] ?? "";
    if (token && !bare.includes(token)) bare.push(token);
  }
  return bare;
}

function catalogForParse(catalog?: MentionTextareaCatalogItem[]) {
  return (catalog ?? []).map((item) => ({
    assetId: item.id,
    assetKind: "asset" as const,
    name: item.name,
    type: item.type,
  }));
}

/** Compute the D-013 parse result; returns null when nothing to report. */
export function computeMentionParseResult(
  value: string,
  catalog?: MentionTextareaCatalogItem[],
): MentionParseResult | null {
  const parsed = parseAssetMentions(value, catalogForParse(catalog));
  const looksLikeMissedMention = extractBareMentions(value);
  const unresolved = parsed.unresolved;
  const resolved = parsed.refs.length;
  if (resolved === 0 && unresolved.length === 0 && looksLikeMissedMention.length === 0) return null;
  return { resolved, unresolved, looksLikeMissedMention };
}

interface HighlightPart {
  type: "text" | "mention" | "unresolved" | "bare";
  text: string;
}

function pushText(parts: HighlightPart[], text: string): void {
  if (!text) return;
  const previous = parts.at(-1);
  if (previous?.type === "text") previous.text += text;
  else parts.push({ type: "text", text });
}

/** One pass: collect structured + bare mention spans, then emit text between them. */
function splitHighlight(value: string, catalog: Map<string, boolean>): HighlightPart[] {
  type Span = { start: number; end: number; kind: HighlightPart["type"] };
  const spans: Span[] = [];
  for (const match of value.matchAll(MENTION_RE)) {
    const start = match.index ?? 0;
    const token = (match[1] ?? "").trim();
    spans.push({
      start,
      end: start + match[0].length,
      kind: catalog.has(token) ? "mention" : "unresolved",
    });
  }
  for (const match of value.matchAll(BARE_MENTION_RE)) {
    const start = match.index ?? 0;
    const insideStructured = spans.some((s) => start >= s.start && start < s.end);
    if (!insideStructured) spans.push({ start, end: start + match[0].length, kind: "bare" });
  }
  spans.sort((a, b) => a.start - b.start);
  const parts: HighlightPart[] = [];
  let last = 0;
  for (const span of spans) {
    if (span.start > last) pushText(parts, value.slice(last, span.start));
    parts.push({ type: span.kind, text: value.slice(span.start, span.end) });
    last = span.end;
  }
  if (last < value.length) pushText(parts, value.slice(last));
  return parts;
}

function renderHighlighted(value: string, catalog: Map<string, boolean>): ReactNode[] {
  const parts = splitHighlight(value, catalog);
  const nodes: ReactNode[] = [];
  let key = 0;
  for (const part of parts) {
    if (part.type === "mention") {
      nodes.push(
        <mark
          key={`m${key++}`}
          className="rounded-mark bg-accent/25 text-accent"
          style={{ padding: 0 }}
        >
          <span className="opacity-40">@[asset:</span>
          {part.text.slice(8, -1)}
          <span className="opacity-40">]</span>
        </mark>,
      );
    } else if (part.type === "unresolved") {
      nodes.push(
        <mark
          key={`u${key++}`}
          className="rounded-mark bg-status-danger-soft text-status-danger-fg"
          style={{ padding: 0 }}
        >
          {part.text}
        </mark>,
      );
    } else if (part.type === "bare") {
      nodes.push(
        <mark
          key={`b${key++}`}
          className="rounded-mark bg-status-warning-soft text-status-warning-fg"
          style={{ padding: 0 }}
        >
          {part.text}
        </mark>,
      );
    } else {
      nodes.push(part.text);
    }
  }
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
  catalog,
  onParseResult,
}: {
  projectId: string;
  value: string;
  onChange: (value: string) => void;
  className?: string;
  placeholder?: string;
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onSelect?: (event: SyntheticEvent<HTMLTextAreaElement>) => void;
  onKeyUp?: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  catalog?: MentionTextareaCatalogItem[];
  onParseResult?: (result: MentionParseResult | null) => void;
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

  const catalogMap = useMemo(
    () => new Map((catalog ?? []).map((item) => [item.name, true])),
    [catalog],
  );
  const parseResult = useMemo(() => computeMentionParseResult(value, catalog), [value, catalog]);
  const lastParseRef = useRef<string>("");
  useEffect(() => {
    const signature = JSON.stringify(parseResult);
    if (onParseResult && signature !== lastParseRef.current) {
      lastParseRef.current = signature;
      onParseResult(parseResult);
    }
  }, [parseResult, onParseResult]);

  function handleChange(next: string, caret: number) {
    onChange(next);
    const before = next.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at >= 0 && (at === 0 || /\s/.test(before[at - 1] ?? ""))) {
      const token = before.slice(at + 1);
      if (!token.includes("]") && !token.includes(" ") && !token.includes("[")) {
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
    const token = asset.name.includes("]") ? asset.id : asset.name;
    onChange(`${before.slice(0, at)}@[asset:${token}] ${value.slice(caret)}`);
    setMentionQuery(null);
    el?.focus();
  }

  /** D-013 分支 3: clicking a missed mention opens the autocomplete pre-filtered. */
  function turnIntoMention(token: string) {
    setMentionQuery(token);
    ref.current?.focus();
  }

  function syncScroll(event: UIEvent<HTMLTextAreaElement>) {
    const el = backdropRef.current;
    if (!el) return;
    el.scrollTop = event.currentTarget.scrollTop;
    el.scrollLeft = event.currentTarget.scrollLeft;
  }

  return (
    <div className="relative">
      {matches.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 z-30 mb-1 overflow-hidden rounded-xl border border-line bg-raised shadow-menu">
          <p className="px-2 pt-1 text-10 uppercase tracking-wide text-zinc-600">{t.mentionHint}</p>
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
      <div className={`relative overflow-hidden focus-within:border-accent ${className ?? ""}`}>
        <div
          ref={backdropRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-2 text-current"
        >
          {renderHighlighted(value, catalogMap)}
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
              className="chip bg-status-success-soft text-status-success-fg"
            >
              {t.mentionResolved}: {mention.label}
            </span>
          ))}
          {feedback.unrecognized.map((mention) => (
            <span
              key={`${mention.start}:${mention.end}`}
              className="chip bg-status-warning-soft text-status-warning-fg"
            >
              {t.mentionUnresolved}: {mention.text}
            </span>
          ))}
        </div>
      )}
      {catalog && parseResult && (
        <div className="mt-1">
          <MentionParseFeedback result={parseResult} onTurnIntoMention={turnIntoMention} />
        </div>
      )}
    </div>
  );
}
