import { ChapterMemoryDeltaSchema } from "@markartland/shared";

/**
 * Running authoring memory — the managed context that keeps an authored novel
 * coherent across chapters without re-sending the whole book to the model.
 *
 * Three layers, persisted in the `novel_memory` row:
 *  - rollingSynopsis : compressed story-so-far (one labeled line per chapter,
 *    re-summarized by the worker when it grows past a threshold).
 *  - keyFacts        : canon the model must not contradict (character states,
 *    open/closed plot threads, planted-vs-paid foreshadowing, timeline, lore).
 *  - tail            : verbatim end of the latest chapter, for voice/continuity.
 *
 * This module is pure and deterministic so it can be unit-tested without an
 * LLM. The chapter-writing worker owns the (LLM) summary + compression calls
 * and feeds their text through these reducers. Compression is intentionally
 * NOT done here — the reducer only flags when it is needed.
 */

export interface NovelKeyFacts {
  /** name → current state ("alive, exiled to the North", "believes X is dead"). */
  characters: Record<string, string>;
  /** Plot threads still open (a promise made to the reader, not yet resolved). */
  openThreads: string[];
  /** Foreshadowing/setups planted but not yet paid off. */
  foreshadow: string[];
  /** Chronology anchors ("Day 3", "Three years later"). */
  timeline: string[];
  /** Established lore/world facts that later chapters must respect. */
  canon: string[];
}

export interface NovelMemoryState {
  rollingSynopsis: string;
  keyFacts: NovelKeyFacts;
  lastChapterIndex: number;
  tail: string;
}

/** The structured update a chapter produces about itself (LLM output). */
export interface ChapterMemoryDelta {
  /** One-paragraph recap of what happened in this chapter. */
  summary?: string;
  characters?: Record<string, string>;
  openThreads?: string[];
  /** Threads from openThreads that this chapter resolved. */
  resolvedThreads?: string[];
  foreshadow?: string[];
  /** Foreshadowing items that this chapter paid off. */
  paidOff?: string[];
  timeline?: string[];
  canon?: string[];
}

/** When the synopsis grows past this many chars the worker re-summarizes it. */
export const SYNOPSIS_COMPRESSION_CHARS = 6000;
/** Verbatim tail length kept for voice/continuity (chars — CJK-friendly). */
export const TAIL_CHARS = 1200;

export function emptyKeyFacts(): NovelKeyFacts {
  return { characters: {}, openThreads: [], foreshadow: [], timeline: [], canon: [] };
}

export function emptyMemory(): NovelMemoryState {
  return { rollingSynopsis: "", keyFacts: emptyKeyFacts(), lastChapterIndex: -1, tail: "" };
}

/** Coerce a possibly-loose DB/json value into a typed NovelKeyFacts. */
export function normalizeKeyFacts(value: unknown): NovelKeyFacts {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const characters: Record<string, string> = {};
  if (v.characters && typeof v.characters === "object") {
    for (const [k, val] of Object.entries(v.characters as Record<string, unknown>)) {
      if (k.trim()) characters[k.trim()] = String(val ?? "");
    }
  }
  return {
    characters,
    openThreads: toStringList(v.openThreads),
    foreshadow: toStringList(v.foreshadow),
    timeline: toStringList(v.timeline),
    canon: toStringList(v.canon),
  };
}

/** Last ~TAIL_CHARS of a chapter, trimmed to a clean line boundary if possible. */
export function extractTail(content: string, maxChars = TAIL_CHARS): string {
  const text = content.trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(text.length - maxChars);
  const nl = cut.indexOf("\n");
  // Drop a leading partial line so the tail starts on a paragraph boundary.
  return (nl > 0 && nl < cut.length - 200 ? cut.slice(nl + 1) : cut).trim();
}

/** Merge a chapter's delta into the prior canon. Unions dedupe; resolved/paid
 * items are removed from the open lists; character states are overwritten. */
export function mergeKeyFacts(prev: NovelKeyFacts, delta: ChapterMemoryDelta): NovelKeyFacts {
  const characters = { ...prev.characters };
  if (delta.characters) {
    for (const [k, val] of Object.entries(delta.characters)) {
      if (k.trim()) characters[k.trim()] = String(val ?? "");
    }
  }
  const openThreads = subtract(
    union(prev.openThreads, toStringList(delta.openThreads)),
    toStringList(delta.resolvedThreads),
  );
  const foreshadow = subtract(
    union(prev.foreshadow, toStringList(delta.foreshadow)),
    toStringList(delta.paidOff),
  );
  return {
    characters,
    openThreads,
    foreshadow,
    timeline: union(prev.timeline, toStringList(delta.timeline)),
    canon: union(prev.canon, toStringList(delta.canon)),
  };
}

/** Append one labeled recap line to the synopsis. */
export function appendChapterSummary(
  synopsis: string,
  chapterIndex: number,
  title: string,
  summary: string,
): string {
  const clean = summary.trim();
  if (!clean) return synopsis;
  const line = `第${chapterIndex + 1}章${title ? `《${title}》` : ""}: ${clean}`;
  return synopsis ? `${synopsis}\n${line}` : line;
}

export function synopsisNeedsCompression(
  synopsis: string,
  maxChars = SYNOPSIS_COMPRESSION_CHARS,
): boolean {
  return synopsis.length > maxChars;
}

/**
 * Fold a freshly written chapter into memory. Pure: appends the recap line,
 * merges canon, and refreshes the verbatim tail. Does NOT compress the synopsis
 * (the worker checks {@link synopsisNeedsCompression} and runs the LLM pass).
 */
export function reduceMemory(
  state: NovelMemoryState,
  chapter: { index: number; title: string; content: string; delta: ChapterMemoryDelta },
): NovelMemoryState {
  return {
    rollingSynopsis: appendChapterSummary(
      state.rollingSynopsis,
      chapter.index,
      chapter.title,
      chapter.delta.summary ?? "",
    ),
    keyFacts: mergeKeyFacts(state.keyFacts, chapter.delta),
    lastChapterIndex: Math.max(state.lastChapterIndex, chapter.index),
    tail: extractTail(chapter.content),
  };
}

/** Render the running-memory block injected into the chapter-writing prompt. */
export function formatMemoryForPrompt(state: NovelMemoryState): string {
  const kf = state.keyFacts;
  const parts: string[] = [];
  if (state.rollingSynopsis.trim()) {
    parts.push(`## 前情提要（已写章节梗概）\n${state.rollingSynopsis.trim()}`);
  }
  const factLines: string[] = [];
  const chars = Object.entries(kf.characters);
  if (chars.length) {
    factLines.push(`### 角色当前状态\n${chars.map(([n, s]) => `- ${n}：${s}`).join("\n")}`);
  }
  if (kf.openThreads.length) {
    factLines.push(`### 未解决的伏笔/悬念（须推进或回收）\n${bullets(kf.openThreads)}`);
  }
  if (kf.foreshadow.length) {
    factLines.push(`### 已埋下、尚未兑现的铺垫\n${bullets(kf.foreshadow)}`);
  }
  if (kf.timeline.length) {
    factLines.push(`### 时间线\n${bullets(kf.timeline)}`);
  }
  if (kf.canon.length) {
    factLines.push(`### 设定铁律（不可矛盾）\n${bullets(kf.canon)}`);
  }
  if (factLines.length) parts.push(`## 关键事实记忆\n${factLines.join("\n\n")}`);
  if (state.tail.trim()) {
    parts.push(`## 上一章结尾原文（保持语感与衔接）\n${state.tail.trim()}`);
  }
  return parts.join("\n\n");
}

/** Parse the chapter-memory-delta JSON object the model returns. Tolerant of
 * markdown fences and surrounding prose. Returns {} when nothing parses. */
export function parseMemoryDelta(text: string): ChapterMemoryDelta {
  const cleaned = text.replace(/```(?:json)?/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") return {};
  const o = parsed as Record<string, unknown>;
  const characters: Record<string, string> = {};
  if (o.characters && typeof o.characters === "object") {
    for (const [k, v] of Object.entries(o.characters as Record<string, unknown>)) {
      if (k.trim()) characters[k.trim()] = String(v ?? "");
    }
  }
  const normalized = {
    summary: typeof o.summary === "string" ? o.summary : "",
    characters,
    openThreads: toStringList(o.openThreads),
    resolvedThreads: toStringList(o.resolvedThreads),
    foreshadow: toStringList(o.foreshadow),
    paidOff: toStringList(o.paidOff),
    timeline: toStringList(o.timeline),
    canon: toStringList(o.canon),
  };
  const validated = ChapterMemoryDeltaSchema.safeParse(normalized);
  return validated.success ? validated.data : {};
}

/* ── small helpers ─────────────────────────────────────────────────────── */

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    return value
      .split(/[\n;；]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function union(a: string[], b: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...a, ...b]) {
    const key = item.trim();
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function subtract(list: string[], remove: string[]): string[] {
  if (remove.length === 0) return list;
  const drop = new Set(remove.map((r) => r.trim()));
  return list.filter((item) => !drop.has(item.trim()));
}

function bullets(items: string[]): string {
  return items.map((i) => `- ${i}`).join("\n");
}
