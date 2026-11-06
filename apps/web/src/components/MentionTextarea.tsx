"use client";

/**
 * 带 `@` 提及补全与高亮的 textarea：真实输入框负责编辑，下面垫一层同名排版的镜像层负责着色。
 *
 * UI owner：提及输入框、补全下拉与解析反馈行的组装；解析归 `parseAssetMentions`，
 * 反馈行归 `MentionParseFeedback`，资产目录由调用方 `catalog` 与组件自身的资产查询合并而成。
 * 存储不变量（D-609）：`value` / `onChange` 一律是存储文本，资产 token 写 id；输入框内部持有「编辑文本」
 * （目录里名称唯一的 id 显示为名称），每次编辑经 `canonicalizeAssetMentionTokens` 换回 id 再对外输出；
 * 插入候选时把 名称→id 记进 `pinned`，同名资产也能落到用户点选的那个。
 * 数据通道：`["mention-assets", projectId]` 查询 GET `/api/projects/{projectId}/assets`（补全候选用，
 * 取前 8 条）；`catalog` 由调用方传入（可带衍生资产）。项目切换会换查询键，缓存按项目隔离。
 * 渲染状态：补全下拉（有匹配时）、正常输入、为空的输入、反馈行（已解析/未解析 chip，`aria-live`）。
 * 响应式：输入区随容器宽度伸缩，无断点分支；无动画。
 * 契约见 `docs/designs/2026-08-12-提示词可控编辑与增强.md` 的 D-013。
 */
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { resolveMentionFeedback } from "@/lib/mentionResolutionFeedback";
import {
  type AssetMentionCatalogItem,
  assetMentionTextForEditor,
  canonicalizeAssetMentionTokens,
  parseAssetMentions,
} from "@muvka/shared";
import { useQuery } from "@tanstack/react-query";
import type { KeyboardEvent, ReactNode, SyntheticEvent, UIEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { MentionParseFeedback, type MentionParseResult } from "./MentionParseFeedback";

/** 补全与解析用的资产条目；`type` 直接作为 chip 文案显示。 */
interface MentionAsset {
  id: string;
  type: string;
  name: string;
}

/** 解析用资产目录项；由调用方（编辑器/预览）构造，衍生资产需带 `assetKind`，缺省按基础资产。 */
export interface MentionTextareaCatalogItem {
  id: string;
  type: string;
  name: string;
  assetKind?: "asset" | "derived_asset";
}

/** 匹配一个 `@[asset:TOKEN]` 结构化提及；存储文本里 TOKEN 是 id，编辑文本里是名称。 */
const MENTION_RE = /@\[asset:([^\]]+)\]/g;
/** 匹配不属于任何结构化提及的裸 `@词`：从 `@` 起取到空白或方括号为止，最长 20 字符。 */
const BARE_MENTION_RE = /@([^\s\[\]]{1,20})/g;

/**
 * 取出所有不在结构化提及范围内的裸 `@词`，按出现顺序去重。
 *
 * 先扫出结构化提及覆盖的区间，再扫裸提及并按起点判断是否落在区间内——裸提及正则本身不认识
 * `@[asset:…]`，不排除就会把结构化的 `@[` 也算成漏写。
 */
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

/** 把调用方的目录项转成共享引用函数要的形状；衍生资产保留 `assetKind`，缺省按基础资产。 */
function catalogForParse(
  catalog?: readonly MentionTextareaCatalogItem[],
): AssetMentionCatalogItem[] {
  return (catalog ?? []).map((item) => ({
    assetId: item.id,
    assetKind: item.assetKind ?? "asset",
    name: item.name,
    type: item.type,
  }));
}

/** 合并目录项转回调用方形状，供 `computeMentionParseResult` 使用并保留 `assetKind`。 */
function toCatalogItem(item: AssetMentionCatalogItem): MentionTextareaCatalogItem {
  return { id: item.assetId, type: item.type, name: item.name, assetKind: item.assetKind };
}

/**
 * 算出 D-013 的解析反馈结果。
 *
 * 三类信息都为空时返回 `null`——调用方据此不渲染反馈行。`resolved` 只统计结构化提及命中数，
 * 不统计裸提及。`value` 应是存储文本（token 为 id）。
 */
export function computeMentionParseResult(
  value: string,
  catalog?: readonly MentionTextareaCatalogItem[],
): MentionParseResult | null {
  const parsed = parseAssetMentions(value, catalogForParse(catalog));
  const looksLikeMissedMention = extractBareMentions(value);
  const unresolved = parsed.unresolved;
  const resolved = parsed.refs.length;
  if (resolved === 0 && unresolved.length === 0 && looksLikeMissedMention.length === 0) return null;
  return { resolved, unresolved, looksLikeMissedMention };
}

/** 高亮层的一段：`mention` 命中目录、`unresolved` 未命中、`bare` 疑似漏写，其余是普通文本。 */
interface HighlightPart {
  type: "text" | "mention" | "unresolved" | "bare";
  text: string;
}

/** 往结果里追加普通文本；与上一段同为文本时合并，避免产生大量零碎片段。 */
function pushText(parts: HighlightPart[], text: string): void {
  if (!text) return;
  const previous = parts.at(-1);
  if (previous?.type === "text") previous.text += text;
  else parts.push({ type: "text", text });
}

/**
 * 一趟扫描把输入切成高亮片段：先收集结构化提及与裸提及的区间，再补齐区间之间的普通文本。
 *
 * 结构化提及按名称是否在目录里分成 `mention`/`unresolved`；裸提及只要不与结构化区间重叠就标成 `bare`。
 * 片段按起点排序后顺序输出，因此输入顺序就是渲染顺序。
 */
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

/**
 * 把高亮片段渲染成节点。
 *
 * 命中目录的结构化提及只把 token 部分着色（`@[asset:` 与 `]` 淡化显示），用 `slice(8, -1)` 去掉
 * 这两段固定前缀后缀。末尾补一个零宽空格：镜像层与 textarea 的换行处理不同，输入以换行结尾时
 * 没有它最后一行的对齐会差一行。
 */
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

/**
 * 带提及的文本输入框。
 *
 * 实现方式是「透明 textarea 叠在镜像层上」：textarea 的文字透明、只留光标，下面那层用同样的字体与
 * 内边距渲染着色文本，滚动位置由 `onScroll` 同步。两层排版必须保持一致，否则光标会与文字错位。
 * 受控组件：`value`/`onChange` 由调用方持有；`onKeyDown`/`onSelect`/`onKeyUp` 原样转发给调用方
 * （`MarkdownEditor` 用它们判改写档位与处理 Escape）。
 * `catalog` 决定高亮与解析反馈；不传时不显示 `MentionParseFeedback`，补全仍可用（走资产查询），
 * 且所有结构化提及都按未命中渲染（没有目录就无法确认命中）。
 */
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
  /** 镜像层，用于跟随 textarea 的滚动。 */
  const backdropRef = useRef<HTMLDivElement>(null);
  /** 当前补全关键词；null 表示下拉关闭。 */
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  // 补全候选来自项目资产列表；键里带 projectId，切项目不会串用上一份目录。
  const assets = useQuery({
    queryKey: ["mention-assets", projectId],
    queryFn: () => api<{ assets: MentionAsset[] }>(`/api/projects/${projectId}/assets`),
  });
  /**
   * 合并目录：调用方目录优先（带衍生资产），组件自己查到的基础资产补缺口，同一 id 只留一项。
   * 编辑文本投影、规范化与解析反馈都用这一份，所以调用方不传 `catalog` 时补全与存 id 仍然可用。
   */
  const mergedCatalog = useMemo<AssetMentionCatalogItem[]>(() => {
    const items = catalogForParse(catalog);
    const seen = new Set(items.map((item) => item.assetId));
    for (const asset of assets.data?.assets ?? []) {
      if (seen.has(asset.id)) continue;
      seen.add(asset.id);
      items.push({ assetId: asset.id, assetKind: "asset", name: asset.name, type: asset.type });
    }
    return items;
  }, [catalog, assets.data]);
  /** 插入候选时记下的 名称→id；同名资产靠它落到用户点选的那个。 */
  const [pinned, setPinned] = useState<ReadonlyMap<string, string>>(() => new Map());
  /** 用户正在编辑的文本；null 表示跟随存储文本投影（外部改了 value 或尚未编辑）。 */
  const [draft, setDraft] = useState<string | null>(null);
  const editorText = draft ?? assetMentionTextForEditor(value, mergedCatalog);
  // 外部 value 变化且与当前编辑文本规范化后的结果不一致时丢弃草稿，回到存储文本的投影。
  useEffect(() => {
    if (draft === null) return;
    const canonical = canonicalizeAssetMentionTokens(draft, mergedCatalog, {
      pinned,
    }).text;
    if (canonical !== value) {
      setDraft(null);
      setPinned(new Map());
    }
  }, [value, draft, mergedCatalog, pinned]);
  /** 编辑文本换回存储文本；同名且无 pinned 的 token 原样保留，由解析反馈标出。 */
  const storedText = useMemo(
    () => canonicalizeAssetMentionTokens(editorText, mergedCatalog, { pinned }).text,
    [editorText, mergedCatalog, pinned],
  );
  /** 名称包含关键词的候选，最多 8 条，避免下拉盖住输入区。 */
  const matches = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return mergedCatalog
      .filter((item) => item.name.toLowerCase().includes(q))
      .slice(0, 8)
      .map((item) => ({ id: item.assetId, type: item.type, name: item.name }));
  }, [mergedCatalog, mentionQuery]);
  // 未命中/命中的逐条 chip 由 `resolveMentionFeedback` 对编辑文本给出（编辑文本里是名称）；
  // 资产还没加载、调用方也没给目录时按空结果处理。
  const feedback = useMemo(
    () =>
      mergedCatalog.length > 0
        ? resolveMentionFeedback(
            editorText,
            mergedCatalog.map((item) => ({ id: item.assetId, name: item.name, aliases: [] })),
          )
        : { recognized: [], unrecognized: [] },
    [mergedCatalog, editorText],
  );

  /** 高亮判定集合：id、名称唯一的名称、本次编辑 pinned 的名称都算命中；重名未 pinned 的不算。 */
  const catalogMap = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of mergedCatalog) counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
    const map = new Map<string, boolean>();
    for (const item of mergedCatalog) {
      map.set(item.assetId, true);
      if (counts.get(item.name) === 1) map.set(item.name, true);
    }
    for (const name of pinned.keys()) map.set(name, true);
    return map;
  }, [mergedCatalog, pinned]);
  // 解析反馈对规范化后的存储文本算：id 命中，名称重名或查不到都计未解析。
  const parseResult = useMemo(
    () =>
      computeMentionParseResult(storedText, catalog ? mergedCatalog.map(toCatalogItem) : undefined),
    [storedText, catalog, mergedCatalog],
  );
  // 用结果签名去重，避免每次重渲染（如父组件换了回调标识）都向上报一次相同结果。
  const lastParseRef = useRef<string>("");
  useEffect(() => {
    const signature = JSON.stringify(parseResult);
    if (onParseResult && signature !== lastParseRef.current) {
      lastParseRef.current = signature;
      onParseResult(parseResult);
    }
  }, [parseResult, onParseResult]);

  /**
   * 输入变化时重判补全：只有在行首或空白后的 `@` 才触发，且 `@` 之后还没出现 `]`、空格或 `[`。
   * 命中这些终止条件就关掉下拉，否则把 `@` 后的片段当关键词。
   */
  function handleChange(next: string, caret: number) {
    setDraft(next);
    onChange(canonicalizeAssetMentionTokens(next, mergedCatalog, { pinned }).text);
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

  /**
   * 把资产插到当前 `@` 处。
   *
   * token 优先用资产名（可读、可跨导出）；名字里含 `]` 时会破坏 `@[asset:…]` 的边界，退回用 id。
   * 插入后补一个空格并把焦点还给输入框，方便继续打字。
   */
  function insert(asset: MentionAsset) {
    const el = ref.current;
    const caret = el?.selectionStart ?? editorText.length;
    const before = editorText.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    const nameUsable = !asset.name.includes("]") && asset.name.trim() !== "";
    const token = nameUsable ? asset.name : asset.id;
    const nextPinned = nameUsable ? new Map(pinned).set(asset.name, asset.id) : pinned;
    setPinned(nextPinned);
    const next = `${before.slice(0, at)}@[asset:${token}] ${editorText.slice(caret)}`;
    setDraft(next);
    onChange(canonicalizeAssetMentionTokens(next, mergedCatalog, { pinned: nextPinned }).text);
    setMentionQuery(null);
    el?.focus();
  }

  /** 点疑似漏写的提及时打开补全下拉并预填成关键词，用户从列表里挑一个正式插入。 */
  function turnIntoMention(token: string) {
    setMentionQuery(token);
    ref.current?.focus();
  }

  /** 镜像层跟随 textarea 滚动，否则高亮文字会与光标错位。 */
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
          <p className="px-2 pt-1 text-10 uppercase tracking-wide text-fg-subtle">
            {t.mentionHint}
          </p>
          {matches.map((asset) => (
            <button
              key={asset.id}
              type="button"
              className="flex w-full items-center gap-2 px-2 py-1 text-left text-12 text-fg-muted hover:bg-accent/20"
              onClick={() => insert(asset)}
            >
              <span className="chip bg-chip text-fg-subtle">{asset.type}</span>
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
          {renderHighlighted(editorText, catalogMap)}
        </div>
        <textarea
          ref={ref}
          className="absolute inset-0 h-full w-full resize-none bg-transparent px-3 py-2 text-transparent caret-fg outline-none placeholder:text-fg-placeholder"
          placeholder={placeholder}
          value={editorText}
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
