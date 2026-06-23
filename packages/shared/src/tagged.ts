/**
 * Parsing for XML-tagged skill outputs. Skills instruct the model to wrap
 * durable creative documents in tags — `<storySkeleton>`, `<adaptationStrategy>`,
 * `<scriptItem name="…">`, `<scriptPlan>` — inside normal assistant text. The
 * runtime parses these into structured durable state so saving never depends on
 * the model remembering to call a state-writing tool.
 *
 * Storyboard rows are NOT captured here: as of the structured-output migration
 * (Phase 3) shots are written exclusively via the schema-validated
 * `write_storyboard_rows` tool, and the legacy `<storyboardTable>` /
 * `<storyboardItem>` capture path has been retired.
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
  return stripTrailingHandoff(lines.join("\n").trim());
}

function isBoundaryNoiseLine(line: string): boolean {
  return /^[\s`*_：:，,\-–—#>]+$/.test(line);
}

/** A user-directed question the model appends after a document ("请问您想继续推进哪个环节？"). */
const HANDOFF_QUESTION = /[?？]\s*$/;
const HANDOFF_HINT =
  /(请问|请选择|接下来|下一步|想(?:推进|继续|了解)|要不要|需要我|是否(?:需要|继续|要)|哪个环节|继续推进|您想|你想|还需要|可以(?:继续|开始)吗)/;

/**
 * Trim a trailing conversational handoff from a captured document. The markdown
 * heading fallback slices to end-of-message, so a closing line like "请问您想
 * 继续推进哪个环节？" gets swallowed into the stored story skeleton. We only drop
 * trailing lines that are clearly user-directed questions (end with ？/? AND
 * carry a handoff phrase), so real document content is never eaten.
 */
function stripTrailingHandoff(content: string): string {
  const lines = content.split("\n");
  while (lines.length > 0) {
    const last = (lines[lines.length - 1] ?? "").trim();
    if (last === "") {
      lines.pop();
      continue;
    }
    if (HANDOFF_QUESTION.test(last) && HANDOFF_HINT.test(last)) {
      lines.pop();
      continue;
    }
    break;
  }
  return lines.join("\n").trim();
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
}

/** One-pass extraction of every captured tag from one assistant message. */
export function parseTaggedOutputs(text: string): TaggedOutputs {
  const tagged = {
    storySkeleton: lastContent(extractTaggedBlocks(text, "storySkeleton")),
    adaptationStrategy: lastContent(extractTaggedBlocks(text, "adaptationStrategy")),
    scriptItems: parseScriptItems(text),
    scriptPlan: extractTaggedBlocks(text, "scriptPlan").at(-1) ?? null,
  };
  const markdown = parseMarkdownPlanningDocuments(text);
  if (
    !tagged.storySkeleton &&
    !tagged.adaptationStrategy &&
    tagged.scriptItems.length === 0 &&
    !tagged.scriptPlan &&
    !markdown.storySkeleton &&
    !markdown.adaptationStrategy
  ) {
    return {
      storySkeleton: null,
      adaptationStrategy: null,
      scriptItems: [],
      scriptPlan: null,
    };
  }
  return {
    storySkeleton: tagged.storySkeleton ?? markdown.storySkeleton,
    adaptationStrategy: tagged.adaptationStrategy ?? markdown.adaptationStrategy,
    scriptItems: tagged.scriptItems,
    scriptPlan: tagged.scriptPlan,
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
    // The last heading's block runs to end-of-message, so trim any trailing
    // conversational handoff the model appended after the document.
    const content = stripTrailingHandoff(text.slice(marker.offset, next).trim());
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
