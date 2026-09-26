/**
 * 从聊天文本提取故事骨架、改编策略、分集剧本和剧本计划标签，供运行时写入持久状态。
 * 分镜行只由通过 schema 校验的 `write_storyboard_rows` 工具写入，不再从 Markdown 表格或旧标签捕获。
 */

/** 一个已捕获标签块的名称、属性与正文。 */
export interface TaggedBlock {
  /** 标签名，由调用方传入；运行时实际捕获的集合见 `CAPTURED_TAGS`。 */
  tag: string;
  attrs: Record<string, string>;
  /** 已清理边界 Markdown 符号与交接提问的正文。 */
  content: string;
}

/** 运行时从聊天文本捕获的全部工作区文档标签。 */
export const CAPTURED_TAGS = [
  "storySkeleton",
  "adaptationStrategy",
  "scriptItem",
  "scriptPlan",
] as const;
/** 可持久化捕获的标签名联合类型。 */
export type CapturedTag = (typeof CAPTURED_TAGS)[number];

/** 提取文本中所有同名标签块；非贪婪匹配并支持重复出现。 */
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

/** 清除标签边界残留的 Markdown 符号与空行，不改动正文内部内容。 */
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

/** 移除正文两端仅含格式符号的行，再检查尾部是否有交接提问。 */
function stripBoundaryNoiseLines(content: string): string {
  const lines = content.trim().split("\n");
  while (lines.length > 0 && isBoundaryNoiseLine(lines[0] ?? "")) lines.shift();
  while (lines.length > 0 && isBoundaryNoiseLine(lines[lines.length - 1] ?? "")) lines.pop();
  return stripTrailingHandoff(lines.join("\n").trim());
}

/** 判断一行是否只有标签边界附近的 Markdown 装饰符。 */
function isBoundaryNoiseLine(line: string): boolean {
  return /^[\s`*_：:，,\-–—#>]+$/.test(line);
}

/** 只匹配以问号结尾的行；是否属于交接提问还需通过 HANDOFF_HINT 判断。 */
const HANDOFF_QUESTION = /[?？]\s*$/;
const HANDOFF_HINT =
  /(请问|请选择|接下来|下一步|想(?:推进|继续|了解)|要不要|需要我|是否(?:需要|继续|要)|哪个环节|继续推进|您想|你想|还需要|可以(?:继续|开始)吗)/;

/** 只删除同时以问号结尾且含交接语的尾行，避免 Markdown 标题回退把模型的追问存进文档。 */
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

/** 解析标签开始部分的双引号、单引号或未加引号属性值。 */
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

/** 从单个剧本标签解析出的候选分集信息。 */
export interface ParsedScriptItem {
  /** 标签名属性；缺省时使用正文第一条非空行。 */
  name: string;
  /** 从名称中解析到的集数；无有效正整数时为 null。 */
  episode: number | null;
  content: string;
}

/** 将所有 `<scriptItem>` 标签块解析为分集候选项。 */
export function parseScriptItems(text: string): ParsedScriptItem[] {
  return extractTaggedBlocks(text, "scriptItem").map((block) => {
    const name = block.attrs.name?.trim() || firstHeading(block.content);
    return { name, episode: parseEpisodeNumber(name), content: block.content };
  });
}

/** 从剧本标题中提取 EP 编号或中文集数，无法识别时返回 null。 */
export function parseEpisodeNumber(name: string): number | null {
  const match = name.match(/EP\s*(\d{1,4})/i) ?? name.match(/第\s*(\d{1,4})\s*[集话話]/);
  if (!match?.[1]) return null;
  const n = Number.parseInt(match[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 取正文第一条非空行作为标题回退，并移除其开头的 Markdown 标题符号。
 * 只要求非空，不要求该行必须是标题行；因此普通段落也会被整行当作标题。
 */
function firstHeading(content: string): string {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#+\s*/, "");
  }
  return "";
}

/** 一条聊天消息中可捕获的文档与分集输出。 */
export interface TaggedOutputs {
  /** 故事骨架正文；null 表示标签与 Markdown 标题都没有命中。 */
  storySkeleton: string | null;
  /** 改编策略正文；null 表示没有命中。 */
  adaptationStrategy: string | null;
  /** 解析出的分集候选；空数组表示消息里没有分集内容。 */
  scriptItems: ParsedScriptItem[];
  /** 分集范围的计划块；目标集数由标签的 episode 或 name 属性提供。 */
  scriptPlan: TaggedBlock | null;
}

/** 提取单条 assistant 消息中的标签输出，并在缺少标签时回退到 Markdown 标题。 */
export function parseTaggedOutputs(text: string): TaggedOutputs {
  const tagged = {
    storySkeleton: lastContent(extractTaggedBlocks(text, "storySkeleton")),
    adaptationStrategy: lastContent(extractTaggedBlocks(text, "adaptationStrategy")),
    scriptItems: parseScriptItems(text),
    scriptPlan: extractTaggedBlocks(text, "scriptPlan").at(-1) ?? null,
  };
  const markdown = parseMarkdownPlanningDocuments(text);
  // 全部未命中时直接返回空结果，避免把无关消息也记成「捕获成功」；
  // 只要有一项命中，标签优先、Markdown 兜底合并。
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

/** 返回最后一个标签块的正文；没有匹配块时返回 null。 */
function lastContent(blocks: TaggedBlock[]): string | null {
  return blocks.at(-1)?.content ?? null;
}

/** 从 Markdown 规划标题切分故事骨架和改编策略，标签输出优先级更高。 */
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
    // 最后一个标题块延伸到消息末尾，因此要清除文档之后附带的交接提问。
    const content = stripTrailingHandoff(text.slice(marker.offset, next).trim());
    if (!content) continue;
    if (marker.kind === "storySkeleton") docs.storySkeleton = content;
    if (marker.kind === "adaptationStrategy") docs.adaptationStrategy = content;
  }
  return docs;
}

/** 按文档出现顺序定位规划标题，后续切片据此确定各文档边界。 */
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

/** 识别简体中文、英文或日文的故事骨架标题。 */
function isStorySkeletonHeading(heading: string): boolean {
  const lower = heading.toLowerCase();
  return (
    heading.includes("故事骨架") ||
    lower.includes("story skeleton") ||
    heading.includes("ストーリー骨格")
  );
}

/** 识别简体中文、英文或日文的改编策略标题。 */
function isAdaptationStrategyHeading(heading: string): boolean {
  const lower = heading.toLowerCase();
  return (
    heading.includes("改编策略") ||
    lower.includes("adaptation strategy") ||
    heading.includes("脚色戦略")
  );
}
