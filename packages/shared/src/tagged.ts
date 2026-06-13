/**
 * Parsing for XML-tagged skill outputs. Skills instruct the model to wrap
 * durable creative documents in tags — `<storySkeleton>`, `<adaptationStrategy>`,
 * `<scriptItem name="…">`, `<scriptPlan>`, `<storyboardTable>` — inside normal
 * assistant text. The runtime parses these into structured durable state so
 * saving never depends on the model remembering to call a state-writing tool.
 */

export interface TaggedBlock {
  tag: string;
  attrs: Record<string, string>;
  content: string;
}

/** All known workspace/document tags the runtime captures from chat text. */
export const CAPTURED_TAGS = [
  "storySkeleton",
  "adaptationStrategy",
  "scriptItem",
  "scriptPlan",
  "storyboardTable",
] as const;
export type CapturedTag = (typeof CAPTURED_TAGS)[number];

/** Extract every `<tag …>…</tag>` block (non-greedy, multi-occurrence). */
export function extractTaggedBlocks(text: string, tag: string): TaggedBlock[] {
  const blocks: TaggedBlock[] = [];
  const pattern = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  for (const match of text.matchAll(pattern)) {
    blocks.push({
      tag,
      attrs: parseAttrs(match[1] ?? ""),
      content: (match[2] ?? "").trim(),
    });
  }
  return blocks;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/([a-zA-Z][\w-]*)\s*=\s*"([^"]*)"/g)) {
    const key = match[1];
    if (key) attrs[key] = match[2] ?? "";
  }
  return attrs;
}

export interface ParsedScriptItem {
  /** value of the name attribute, falling back to the first heading line */
  name: string;
  /** episode number parsed from the name ("EP07" / "第7集"), if present */
  episode: number | null;
  content: string;
}

/** Parse `<scriptItem name="…">…</scriptItem>` blocks into episode candidates. */
export function parseScriptItems(text: string): ParsedScriptItem[] {
  return extractTaggedBlocks(text, "scriptItem").map((block) => {
    const name = block.attrs.name?.trim() || firstHeading(block.content);
    return { name, episode: parseEpisodeNumber(name), content: block.content };
  });
}

/** Pull an episode number out of a script title, e.g. "作品 EP07：标题" → 7. */
export function parseEpisodeNumber(name: string): number | null {
  const match = name.match(/EP\s*(\d{1,4})/i) ?? name.match(/第\s*(\d{1,4})\s*[集话話]/);
  if (!match?.[1]) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function firstHeading(content: string): string {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#+\s*/, "");
  }
  return "";
}

export interface TaggedOutputs {
  storySkeleton: string | null;
  adaptationStrategy: string | null;
  scriptItems: ParsedScriptItem[];
  /** episode-scoped: target EP comes from the tag's episode/name attrs if present */
  scriptPlan: TaggedBlock | null;
  storyboardTable: TaggedBlock | null;
}

/** One-pass extraction of every captured tag from one assistant message. */
export function parseTaggedOutputs(text: string): TaggedOutputs {
  // Cheap pre-check: most messages carry no tags at all.
  const hasAny = CAPTURED_TAGS.some((tag) => text.includes(`<${tag}`));
  if (!hasAny) {
    return {
      storySkeleton: null,
      adaptationStrategy: null,
      scriptItems: [],
      scriptPlan: null,
      storyboardTable: null,
    };
  }
  return {
    storySkeleton: lastContent(extractTaggedBlocks(text, "storySkeleton")),
    adaptationStrategy: lastContent(extractTaggedBlocks(text, "adaptationStrategy")),
    scriptItems: parseScriptItems(text),
    scriptPlan: extractTaggedBlocks(text, "scriptPlan").at(-1) ?? null,
    storyboardTable: extractTaggedBlocks(text, "storyboardTable").at(-1) ?? null,
  };
}

function lastContent(blocks: TaggedBlock[]): string | null {
  return blocks.at(-1)?.content ?? null;
}
