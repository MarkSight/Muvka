/**
 * 把剧集与设定类资料汇成确定性的抽取批次，供视觉资产抽取 worker 消费。
 *
 * 数据通道：剧集、故事圣经、角色/世界观设定、事件表 → 本模块切片与分批 → 资产抽取任务。
 * 边界：只读输入、只产出数据；不落库、不调用 provider、不改任何来源行。
 * 不变量：
 *   1. 输出顺序确定：来源按优先级、剧集号、来源 id 排序，同一输入两次调用结果一致。
 *   2. 预算只会增加批次数，绝不丢弃来源尾部（`truncated` 只表示被切开）。
 *   3. 事件备注与原文引用故意不采集，避免未经确认的视觉猜测变成资产外观事实。
 * 单位：所有字符数按 Unicode 码点计（`codePointLength`），不是 UTF-16 长度也不是字节数。
 */

import { createHash } from "node:crypto";
import {
  type AssetVisualSourceRef,
  type AssetVisualSourceType,
  canonicalJsonStringify,
} from "@markartland/shared";

/** 一个剧集及其工作区；抽取用到的是 id、剧集号、名称、正文与结构化块。 */
export interface AssetExtractionEpisodeSource {
  id: string;
  episode: number;
  name: string;
  content?: string;
  structured?: Record<string, unknown>;
  workspaces?: Array<{
    id: string;
    kind: string;
    content?: string;
    structured?: Record<string, unknown>;
  }>;
}

/** 抽取可用的全部资料入口；某个字段缺省表示这类资料不存在。 */
export interface AssetExtractionSourceInput {
  storyBible?: {
    id: string;
    content?: string;
    structured?: Record<string, unknown>;
  };
  characterSettings?: Array<{
    id: string;
    name: string;
    appearance?: string;
    bio?: string;
    structured?: Record<string, unknown>;
  }>;
  worldSettings?: Array<{ id: string; title: string; category?: string; content: string }>;
  episodes?: AssetExtractionEpisodeSource[];
  events?: Array<{
    id: string;
    chapterTitle: string;
    order: number;
    coreEvent: string;
    characters: string[];
  }>;
}

/** 一个来源切片：定位（来源引用、块序）、长度（码点）与给模型的上下文摘要。 */
export interface AssetExtractionChunk {
  /** 由内容 hash 派生的稳定 id（`extract-` + hash 前 20 位），同一来源同一块重复生成也一样。 */
  chunkId: string;
  /** 块的 sha256，参与批次 id 计算；来源内容、块序或块内容变化都会改它。 */
  chunkHash: string;
  sourceRef: AssetVisualSourceRef;
  sourceType: AssetVisualSourceType;
  /** 给模型看的来源标签（如「EP 1 script」），已拼好剧集号。 */
  sourceLabel: string;
  /** 所属剧集号；null 表示不属于任何剧集（故事圣经、角色、世界观等全局资料）。 */
  episodeNumber: number | null;
  /** 来源优先级 0..5，数字越小越先送给模型；同时决定输出顺序。 */
  priority: number;
  /** 块序号，从 0 开始。 */
  chunkIndex: number;
  /** 该来源被切成的总块数；大于 1 说明来源太长。 */
  chunkCount: number;
  /** 来源总长度，单位码点。 */
  sourceLength: number;
  /** 本块长度，单位码点。 */
  chunkLength: number;
  /** true 只表示来源被切开，绝不表示尾部被丢弃。 */
  truncated: boolean;
  /** 给模型的上下文摘要：来源标签、剧集号与上一块的尾部片段。 */
  contextSummary: string;
  content: string;
}

/** 一批按预算切好的块，供一次抽取调用消费。 */
export interface AssetExtractionBatch {
  /** 由批内各块 hash 派生的稳定 id（`extract-batch-` + hash 前 20 位）。 */
  batchId: string;
  chunks: AssetExtractionChunk[];
  /** 批内块长度合计，单位码点。 */
  totalChars: number;
}

/** 覆盖度诊断：计数、字符数（码点）与被切开的来源；用于排查资料缺失或分片异常。 */
export interface AssetExtractionCoverageDiagnostics {
  sourceCount: number;
  chunkCount: number;
  batchCount: number;
  /** 全部来源的内容长度合计，单位码点。 */
  sourceChars: number;
  /** 实际发出的块长度合计；正常情况下与 `sourceChars` 相等（切片不丢字）。 */
  emittedChars: number;
  /** 六类预期来源里一个都没出现的类型，用来提示资料缺失。 */
  missingSourceTypes: AssetVisualSourceType[];
  /** 被切开的来源 id 列表。 */
  splitSourceIds: string[];
  sourceCounts: Partial<Record<AssetVisualSourceType, number>>;
  /** 出现过的剧集号，升序去重。 */
  episodeNumbers: number[];
}

/** 汇编结果：块、批次与诊断三件套，一次调用全部产出。 */
export interface AssetExtractionSourceAssembly {
  chunks: AssetExtractionChunk[];
  batches: AssetExtractionBatch[];
  diagnostics: AssetExtractionCoverageDiagnostics;
}

/** 切片与分批的上限（均按码点）；低于下限的取值会被收敛，见 `assembleAssetExtractionSources`。 */
export interface AssetExtractionSourceOptions {
  /** 单块最大长度，单位码点；下限 64，缺省 4000。 */
  maxChunkChars?: number;
  /** 单批最大长度，单位码点；下限取 `maxChunkChars`，缺省 12000。 */
  maxBatchChars?: number;
  /** 每块携带的上一块尾部上下文长度，单位码点；缺省 240，最小 0。 */
  contextChars?: number;
}

interface RawSource {
  sourceType: AssetVisualSourceType;
  sourceId: string;
  label: string;
  content: string;
  episodeNumber: number | null;
  /** 0..5，越小越先；来自本文件里各采集分支的固定取值。 */
  priority: number;
}

/** 诊断用的预期来源类型：一个都没出现说明资料不全，不阻断抽取。 */
const EXPECTED_SOURCE_TYPES: AssetVisualSourceType[] = [
  "story_setting",
  "character_setting",
  "world_setting",
  "episode_workspace",
  "script",
  "event_summary",
];

/** 内容 sha256（hex）；块 id 与批次 id 都由它派生。 */
function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 按码点计长；直接用 `length` 会让代理对（emoji 等）算成两个字符。 */
function codePointLength(value: string): number {
  return Array.from(value).length;
}

/** 结构化数据序列化成规范 JSON（键序稳定，摘要可复现）；空对象按没有内容处理。 */
function serializeStructured(value: Record<string, unknown> | undefined): string {
  return value && Object.keys(value).length > 0 ? canonicalJsonStringify(value) : "";
}

/** 逐段 trim、丢空段后用换行拼接。 */
function joinNonEmpty(parts: Array<string | undefined>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join("\n");
}

/**
 * 采集全部可用来源，给每条标上类型、优先级与剧集号。
 *
 * 固定优先级：故事圣经 0 → 角色 1 → 世界观 2 → 剧集工作区 3 → 剧本 4 → 事件 5；
 * 内容 trim 后为空的来源直接丢弃，不占位置。输出前按优先级、剧集号（全局资料算 0）、来源 id 排序，
 * 让同一份资料无论数据库返回什么顺序都产出同一批块。
 */
function rawSources(input: AssetExtractionSourceInput): RawSource[] {
  const sources: RawSource[] = [];
  const push = (source: RawSource) => {
    const content = source.content.trim();
    if (content) sources.push({ ...source, content });
  };

  if (input.storyBible) {
    push({
      sourceType: "story_setting",
      sourceId: input.storyBible.id,
      label: "Story Bible",
      content: joinNonEmpty([
        serializeStructured(input.storyBible.structured),
        input.storyBible.content,
      ]),
      episodeNumber: null,
      priority: 0,
    });
  }
  for (const character of input.characterSettings ?? []) {
    push({
      sourceType: "character_setting",
      sourceId: character.id,
      label: `Character: ${character.name}`,
      content: joinNonEmpty([
        character.name,
        character.appearance,
        character.bio,
        serializeStructured(character.structured),
      ]),
      episodeNumber: null,
      priority: 1,
    });
  }
  for (const world of input.worldSettings ?? []) {
    push({
      sourceType: "world_setting",
      sourceId: world.id,
      label: `World: ${world.title}`,
      content: joinNonEmpty([world.category, world.title, world.content]),
      episodeNumber: null,
      priority: 2,
    });
  }
  for (const episode of input.episodes ?? []) {
    for (const workspace of episode.workspaces ?? []) {
      push({
        sourceType: "episode_workspace",
        sourceId: workspace.id,
        label: `EP ${episode.episode} ${workspace.kind}`,
        content: joinNonEmpty([serializeStructured(workspace.structured), workspace.content]),
        episodeNumber: episode.episode,
        priority: 3,
      });
    }
    push({
      sourceType: "episode_workspace",
      sourceId: `${episode.id}:structured`,
      label: `EP ${episode.episode} structured`,
      content: serializeStructured(episode.structured),
      episodeNumber: episode.episode,
      priority: 3,
    });
    push({
      sourceType: "script",
      sourceId: episode.id,
      label: `EP ${episode.episode} ${episode.name}`,
      content: episode.content ?? "",
      episodeNumber: episode.episode,
      priority: 4,
    });
  }
  for (const event of input.events ?? []) {
    // 事件的备注与原文引用故意不采集：未确认的视觉猜测不能经由这条兜底路径变成资产外观事实。
    push({
      sourceType: "event_summary",
      sourceId: event.id,
      label: `${event.chapterTitle} #${event.order + 1}`,
      content: joinNonEmpty([
        event.coreEvent,
        event.characters.length > 0 ? `characters: ${event.characters.join(", ")}` : "",
      ]),
      episodeNumber: null,
      priority: 5,
    });
  }

  return sources.sort(
    (left, right) =>
      left.priority - right.priority ||
      (left.episodeNumber ?? 0) - (right.episodeNumber ?? 0) ||
      left.sourceId.localeCompare(right.sourceId),
  );
}

/**
 * 在块内挑一个尽量自然的切点。
 *
 * 候选区间是 `[start + 60% 上限, 硬切点]`——留出的 40% 是下限，避免把块切得太碎。
 * 从后往前找换行，或「句末标点（。！？.）+ 换行/空格/结尾」的位置；找不到就按上限硬切。
 * 切点位置是「下一块的起始下标」，所以返回 `hardEnd` 时本块正好用满上限。
 */
function preferredBreak(chars: string[], start: number, limit: number): number {
  const hardEnd = Math.min(chars.length, start + limit);
  if (hardEnd === chars.length) return hardEnd;
  const earliest = start + Math.floor(limit * 0.6);
  for (let index = hardEnd; index > earliest; index -= 1) {
    const previous = chars[index - 1];
    const current = chars[index];
    if (
      previous === "\n" ||
      ((previous === "。" || previous === "！" || previous === "？" || previous === ".") &&
        (current === "\n" || current === " " || current === undefined))
    ) {
      return index;
    }
  }
  return hardEnd;
}

/** 按码点切片，保证不会把一个代理对切成两半；每片都尽量落在 {@link preferredBreak} 选的断点上。 */
function splitUnicode(value: string, maxChars: number): string[] {
  const chars = Array.from(value);
  const parts: string[] = [];
  let offset = 0;
  while (offset < chars.length) {
    const end = preferredBreak(chars, offset, maxChars);
    parts.push(chars.slice(offset, end).join(""));
    offset = end;
  }
  return parts;
}

/**
 * 把一个来源切成块，并补齐定位与上下文信息。
 *
 * 块 hash 把来源类型、来源 id、来源整体 hash、块序与块内容一起摘要，所以换序或改内容都会换 id；
 * `chunkId` 取 hash 前 20 位（碰撞概率可忽略，够短好读）。
 * `contextSummary` 带上一块的尾部 `contextChars` 个码点，让模型知道这块接在什么内容后面；
 * 长度字段都按码点计。
 */
function chunksForSource(
  source: RawSource,
  maxChunkChars: number,
  contextChars: number,
): AssetExtractionChunk[] {
  const parts = splitUnicode(source.content, maxChunkChars);
  const sourceHash = hashText(source.content);
  const sourceRef: AssetVisualSourceRef = {
    sourceType: source.sourceType,
    sourceId: source.sourceId,
    contentHash: sourceHash,
    ...(source.episodeNumber === null ? {} : { episodeNumber: source.episodeNumber }),
  };
  return parts.map((content, chunkIndex) => {
    const previous = chunkIndex > 0 ? Array.from(parts[chunkIndex - 1] ?? "") : [];
    const contextTail = previous
      .slice(Math.max(0, previous.length - contextChars))
      .join("")
      .trim();
    const contextSummary = [
      source.label,
      source.episodeNumber === null ? null : `episode=${source.episodeNumber}`,
      contextTail ? `previous-tail=${contextTail}` : null,
    ]
      .filter((value): value is string => Boolean(value))
      .join(" | ");
    const chunkHash = hashText(
      `${source.sourceType}\u0000${source.sourceId}\u0000${sourceHash}\u0000${chunkIndex}\u0000${content}`,
    );
    return {
      chunkId: `extract-${chunkHash.slice(0, 20)}`,
      chunkHash,
      sourceRef,
      sourceType: source.sourceType,
      sourceLabel: source.label,
      episodeNumber: source.episodeNumber,
      priority: source.priority,
      chunkIndex,
      chunkCount: parts.length,
      sourceLength: codePointLength(source.content),
      chunkLength: codePointLength(content),
      truncated: parts.length > 1,
      contextSummary,
      content,
    };
  });
}

/**
 * 贪婪分批：按顺序往里塞，下一块会超过上限就先收口。
 *
 * 所以单个超长块会独占一批（先 flush 再加），不会为了凑批把来源顺序打乱。
 * 批次 id 由批内块 hash 串派生，同样输入结果稳定。
 */
function batchChunks(
  chunks: AssetExtractionChunk[],
  maxBatchChars: number,
): AssetExtractionBatch[] {
  const batches: AssetExtractionBatch[] = [];
  let current: AssetExtractionChunk[] = [];
  let totalChars = 0;
  const flush = () => {
    if (current.length === 0) return;
    const hash = hashText(current.map((chunk) => chunk.chunkHash).join("\n"));
    batches.push({ batchId: `extract-batch-${hash.slice(0, 20)}`, chunks: current, totalChars });
    current = [];
    totalChars = 0;
  };
  for (const chunk of chunks) {
    if (current.length > 0 && totalChars + chunk.chunkLength > maxBatchChars) flush();
    current.push(chunk);
    totalChars += chunk.chunkLength;
  }
  flush();
  return batches;
}

/**
 * 把全部持久化资料汇成确定性的、有上限的批次。
 *
 * 预算只影响批次数，绝不丢弃来源尾部。选项会先做下限收敛：单块至少 64 码点、单批不小于单块、
 * 上下文不小于 0——这样坏配置最多产出很多小批，不会产出空块或丢字。
 */
export function assembleAssetExtractionSources(
  input: AssetExtractionSourceInput,
  options: AssetExtractionSourceOptions = {},
): AssetExtractionSourceAssembly {
  const maxChunkChars = Math.max(64, options.maxChunkChars ?? 4_000);
  const maxBatchChars = Math.max(maxChunkChars, options.maxBatchChars ?? 12_000);
  const contextChars = Math.max(0, options.contextChars ?? 240);
  const sources = rawSources(input);
  const chunks = sources.flatMap((source) => chunksForSource(source, maxChunkChars, contextChars));
  const batches = batchChunks(chunks, maxBatchChars);
  const sourceCounts: Partial<Record<AssetVisualSourceType, number>> = {};
  for (const source of sources)
    sourceCounts[source.sourceType] = (sourceCounts[source.sourceType] ?? 0) + 1;
  const presentTypes = new Set(sources.map((source) => source.sourceType));
  return {
    chunks,
    batches,
    diagnostics: {
      sourceCount: sources.length,
      chunkCount: chunks.length,
      batchCount: batches.length,
      sourceChars: sources.reduce((sum, source) => sum + codePointLength(source.content), 0),
      emittedChars: chunks.reduce((sum, chunk) => sum + chunk.chunkLength, 0),
      missingSourceTypes: EXPECTED_SOURCE_TYPES.filter((type) => !presentTypes.has(type)),
      splitSourceIds: sources
        .filter((source) => codePointLength(source.content) > maxChunkChars)
        .map((source) => source.sourceId),
      sourceCounts,
      episodeNumbers: [
        ...new Set(
          sources
            .map((source) => source.episodeNumber)
            .filter((episode): episode is number => episode !== null),
        ),
      ].sort((left, right) => left - right),
    },
  };
}
