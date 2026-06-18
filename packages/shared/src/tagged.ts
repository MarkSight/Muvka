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
  "storyboardItem",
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
      content: cleanCapturedContent(match[2] ?? "", tag),
    });
  }
  return blocks;
}

function cleanCapturedContent(content: string, tag: string): string {
  let cleaned = content.trim();
  const opening = new RegExp(`^[\\s\`*_：:，,\\-–—#>]*<${tag}(\\s[^>]*)?>\\s*`);
  const closing = new RegExp(`\\s*</${tag}>[\\s\`*_：:，,\\-–—#>]*$`);
  while (opening.test(cleaned)) {
    cleaned = cleaned.replace(opening, "").trim();
  }
  while (closing.test(cleaned)) {
    cleaned = cleaned.replace(closing, "").trim();
  }
  return stripBoundaryNoiseLines(cleaned);
}

function stripBoundaryNoiseLines(content: string): string {
  const lines = content.trim().split("\n");
  while (lines.length > 0 && isBoundaryNoiseLine(lines[0] ?? "")) lines.shift();
  while (lines.length > 0 && isBoundaryNoiseLine(lines[lines.length - 1] ?? "")) lines.pop();
  return lines.join("\n").trim();
}

function isBoundaryNoiseLine(line: string): boolean {
  return /^[\s`*_：:，,\-–—#>]+$/.test(line);
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of raw.matchAll(/([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    const key = match[1];
    if (key) {
      attrs[key] =
        (match[2] !== undefined ? match[2] : match[3] !== undefined ? match[3] : match[4]) ?? "";
    }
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
  storyboardItems: TaggedBlock[];
}

/** One-pass extraction of every captured tag from one assistant message. */
export function parseTaggedOutputs(text: string): TaggedOutputs {
  const tagged = {
    storySkeleton: lastContent(extractTaggedBlocks(text, "storySkeleton")),
    adaptationStrategy: lastContent(extractTaggedBlocks(text, "adaptationStrategy")),
    scriptItems: parseScriptItems(text),
    scriptPlan: extractTaggedBlocks(text, "scriptPlan").at(-1) ?? null,
    storyboardTable: extractTaggedBlocks(text, "storyboardTable").at(-1) ?? null,
    storyboardItems: extractTaggedBlocks(text, "storyboardItem"),
  };
  const markdown = parseMarkdownPlanningDocuments(text);
  if (
    !tagged.storySkeleton &&
    !tagged.adaptationStrategy &&
    tagged.scriptItems.length === 0 &&
    !tagged.scriptPlan &&
    !tagged.storyboardTable &&
    tagged.storyboardItems.length === 0 &&
    !markdown.storySkeleton &&
    !markdown.adaptationStrategy
  ) {
    return {
      storySkeleton: null,
      adaptationStrategy: null,
      scriptItems: [],
      scriptPlan: null,
      storyboardTable: null,
      storyboardItems: [],
    };
  }
  return {
    storySkeleton: tagged.storySkeleton ?? markdown.storySkeleton,
    adaptationStrategy: tagged.adaptationStrategy ?? markdown.adaptationStrategy,
    scriptItems: tagged.scriptItems,
    scriptPlan: tagged.scriptPlan,
    storyboardTable: tagged.storyboardTable,
    storyboardItems: tagged.storyboardItems,
  };
}

function lastContent(blocks: TaggedBlock[]): string | null {
  return blocks.at(-1)?.content ?? null;
}

function parseMarkdownPlanningDocuments(text: string): {
  storySkeleton: string | null;
  adaptationStrategy: string | null;
} {
  const markers = findPlanningHeadings(text);
  if (markers.length === 0) return { storySkeleton: null, adaptationStrategy: null };

  const docs: { storySkeleton: string | null; adaptationStrategy: string | null } = {
    storySkeleton: null,
    adaptationStrategy: null,
  };
  for (const [index, marker] of markers.entries()) {
    const next = markers[index + 1]?.offset ?? text.length;
    const content = text.slice(marker.offset, next).trim();
    if (!content) continue;
    if (marker.kind === "storySkeleton") docs.storySkeleton = content;
    if (marker.kind === "adaptationStrategy") docs.adaptationStrategy = content;
  }
  return docs;
}

function findPlanningHeadings(
  text: string,
): { kind: "storySkeleton" | "adaptationStrategy"; offset: number }[] {
  const markers: { kind: "storySkeleton" | "adaptationStrategy"; offset: number }[] = [];
  const linePattern = /^#{1,3}\s+(.+)$/gm;
  for (const match of text.matchAll(linePattern)) {
    const heading = match[1]?.trim() ?? "";
    const offset = match.index ?? 0;
    if (isAdaptationStrategyHeading(heading)) {
      markers.push({ kind: "adaptationStrategy", offset });
    } else if (isStorySkeletonHeading(heading)) {
      markers.push({ kind: "storySkeleton", offset });
    }
  }
  return markers;
}

function isStorySkeletonHeading(heading: string): boolean {
  const lower = heading.toLowerCase();
  return (
    heading.includes("故事骨架") ||
    lower.includes("story skeleton") ||
    heading.includes("ストーリー骨格")
  );
}

function isAdaptationStrategyHeading(heading: string): boolean {
  const lower = heading.toLowerCase();
  return (
    heading.includes("改编策略") ||
    lower.includes("adaptation strategy") ||
    heading.includes("脚色戦略")
  );
}
