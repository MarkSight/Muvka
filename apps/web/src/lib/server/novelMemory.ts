/**
 * 小说写作的运行记忆：让跨章写作保持一致、又不把整本书重发一遍的受管上下文。
 *
 * 三层，都持久化在 `novel_memory` 一行里：
 *  - rollingSynopsis：压缩后的前情，每章一行带标注；超过阈值后由 worker 重新总结。
 *  - keyFacts：模型不得矛盾的设定（角色状态、未决线索、已埋未兑现的铺垫、时间线、世界设定）。
 *  - tail：最新一章结尾的原文，用来保持语感与衔接。
 *
 * 本模块是纯函数、可确定性重放，不依赖 LLM，因此能脱离模型做单测。写章 worker 负责（LLM 的）
 * 总结与压缩调用，把文本喂给这里的 reducer。压缩本身刻意不在这里做——只在需要压缩时置位。
 */

import { ChapterMemoryDeltaSchema } from "@markartland/shared";

/** 模型必须遵守的设定集合；`characters` 是覆盖语义，数组类字段是并集语义。 */
export interface NovelKeyFacts {
  /** 角色名 → 当前状态（`alive, exiled to the North`、`believes X is dead`）。 */
  characters: Record<string, string>;
  /** 仍悬着的情节线：对读者许下、尚未兑付的承诺。 */
  openThreads: string[];
  /** 已埋下但还没兑现的伏笔与铺垫。 */
  foreshadow: string[];
  /** 时间锚点（`Day 3`、`Three years later`）。 */
  timeline: string[];
  /** 已确立的世界设定，后续章节不得与之矛盾。 */
  canon: string[];
}

/** 运行记忆的完整状态；由 `novel_memory` 行还原，经 reducer 逐章推进。 */
export interface NovelMemoryState {
  /** 压缩后的前情；每章一行，见 {@link appendChapterSummary}。 */
  rollingSynopsis: string;
  keyFacts: NovelKeyFacts;
  /** 已折进记忆的最大章序号（0 起）；`-1` 表示还没写过任何章。 */
  lastChapterIndex: number;
  /** 最新一章结尾原文，长度见 {@link TAIL_CHARS}。 */
  tail: string;
}

/** 一章对自己产出的结构化更新（LLM 输出）。 */
export interface ChapterMemoryDelta {
  /** 本章发生了什么的一段梗概。 */
  summary?: string;
  characters?: Record<string, string>;
  openThreads?: string[];
  /** `openThreads` 里被本章解决的线索。 */
  resolvedThreads?: string[];
  foreshadow?: string[];
  /** `foreshadow` 里被本章兑现的铺垫。 */
  paidOff?: string[];
  timeline?: string[];
  canon?: string[];
}

/** 前情超过这么多字符时，worker 触发一次重新总结（压缩）。 */
export const SYNOPSIS_COMPRESSION_CHARS = 6000;
/** 为语感与衔接保留的上一章结尾原文长度（字符；按 CJK 一字一字符计）。 */
export const TAIL_CHARS = 1200;

/** 空的关键事实集合；`lastChapterIndex` 的初值在 {@link emptyMemory}。 */
export function emptyKeyFacts(): NovelKeyFacts {
  return { characters: {}, openThreads: [], foreshadow: [], timeline: [], canon: [] };
}

/** 新小说的初始记忆：`lastChapterIndex` 为 -1，表示还没折进任何章。 */
export function emptyMemory(): NovelMemoryState {
  return { rollingSynopsis: "", keyFacts: emptyKeyFacts(), lastChapterIndex: -1, tail: "" };
}

/** 把库/JSON 里的松散值强制成 `NovelKeyFacts`；形状不认识就退化成空，不抛错（读旧数据用）。 */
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

/**
 * 取正文结尾最多 `maxChars` 个字符，尽量从整行开始（丢掉开头的半行）。
 *
 * 换行位置距末尾不足 200 字符时保留这半行：丢了就只剩一小截，衔接价值反而更低。
 */
export function extractTail(content: string, maxChars = TAIL_CHARS): string {
  const text = content.trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(text.length - maxChars);
  const nl = cut.indexOf("\n");
  // 丢掉开头的半行，让结尾原文从整段开始。
  return (nl > 0 && nl < cut.length - 200 ? cut.slice(nl + 1) : cut).trim();
}

/**
 * 把一章的增量并进既有设定：数组求并集去重（保持首次出现顺序），`resolvedThreads`/`paidOff`
 * 从对应开放列表里移除，角色状态用本章值覆盖。
 */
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

/** 追加一行带章节标注的梗概；`summary` 为空白时原样返回不改前情。 */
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

/** 前情长度是否超过阈值（严格大于；等于不触发）。 */
export function synopsisNeedsCompression(
  synopsis: string,
  maxChars = SYNOPSIS_COMPRESSION_CHARS,
): boolean {
  return synopsis.length > maxChars;
}

/**
 * 把刚写完的一章折进记忆：追加梗概行、合并设定、刷新结尾原文。纯函数。
 *
 * 不做前情压缩（worker 自己判 {@link synopsisNeedsCompression} 后再跑 LLM）；
 * `lastChapterIndex` 取两值较大者，重写旧章不会让记忆倒退。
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

/** 渲染注入写章提示词的运行记忆块：前情 → 关键事实 → 上一章结尾原文；某段为空则整段省略。 */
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

/**
 * 解析模型返回的章记忆增量 JSON；容忍代码围栏与前后解释性文字。
 *
 * 解析或 schema 校验失败返回 `{}` 而不是抛错——记不住一章不该让写章任务失败。
 */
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

// ── 小工具 ────────────────────────────────────────────────────────────────────

/** 宽松转字符串数组：数组逐项 trim 丢空；字符串按换行或分号拆；其他形状返回空数组。 */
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

/** 并集去重，保留首次出现顺序；按 trim 后的值判重，空串丢弃。 */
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

/** 从 `list` 中移除出现在 `remove` 里的项（按 trim 后的值比）；`remove` 为空时原样返回。 */
function subtract(list: string[], remove: string[]): string[] {
  if (remove.length === 0) return list;
  const drop = new Set(remove.map((r) => r.trim()));
  return list.filter((item) => !drop.has(item.trim()));
}

/** 每项渲染成一行 `- xxx`，供提示词里的列表段使用。 */
function bullets(items: string[]): string {
  return items.map((i) => `- ${i}`).join("\n");
}
