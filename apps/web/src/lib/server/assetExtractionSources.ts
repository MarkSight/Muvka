import { createHash } from "node:crypto";
import {
  type AssetVisualSourceRef,
  type AssetVisualSourceType,
  canonicalJsonStringify,
} from "@markartland/shared";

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

export interface AssetExtractionChunk {
  chunkId: string;
  chunkHash: string;
  sourceRef: AssetVisualSourceRef;
  sourceType: AssetVisualSourceType;
  sourceLabel: string;
  episodeNumber: number | null;
  priority: number;
  chunkIndex: number;
  chunkCount: number;
  sourceLength: number;
  chunkLength: number;
  /** True means the source was split, never that its tail was discarded. */
  truncated: boolean;
  contextSummary: string;
  content: string;
}

export interface AssetExtractionBatch {
  batchId: string;
  chunks: AssetExtractionChunk[];
  totalChars: number;
}

export interface AssetExtractionCoverageDiagnostics {
  sourceCount: number;
  chunkCount: number;
  batchCount: number;
  sourceChars: number;
  emittedChars: number;
  missingSourceTypes: AssetVisualSourceType[];
  splitSourceIds: string[];
  sourceCounts: Partial<Record<AssetVisualSourceType, number>>;
  episodeNumbers: number[];
}

export interface AssetExtractionSourceAssembly {
  chunks: AssetExtractionChunk[];
  batches: AssetExtractionBatch[];
  diagnostics: AssetExtractionCoverageDiagnostics;
}

export interface AssetExtractionSourceOptions {
  maxChunkChars?: number;
  maxBatchChars?: number;
  contextChars?: number;
}

interface RawSource {
  sourceType: AssetVisualSourceType;
  sourceId: string;
  label: string;
  content: string;
  episodeNumber: number | null;
  priority: number;
}

const EXPECTED_SOURCE_TYPES: AssetVisualSourceType[] = [
  "story_setting",
  "character_setting",
  "world_setting",
  "episode_workspace",
  "script",
  "event_summary",
];

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function serializeStructured(value: Record<string, unknown> | undefined): string {
  return value && Object.keys(value).length > 0 ? canonicalJsonStringify(value) : "";
}

function joinNonEmpty(parts: Array<string | undefined>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter(Boolean)
    .join("\n");
}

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
    // Event notes/source quotes are deliberately excluded: unconfirmed visual
    // guesses must not become asset appearance facts through this fallback.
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
 * Assemble every durable story source into deterministic, bounded batches.
 * Budgeting creates more batches; it never discards the end of a source.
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
