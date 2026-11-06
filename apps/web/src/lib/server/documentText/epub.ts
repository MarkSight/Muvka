/**
 * EPUB 抽取（D-603）：`META-INF/container.xml` → OPF（元数据、manifest、spine）→ 按 spine 顺序读 XHTML。
 * 目录取 EPUB3 导航文档的 `toc` 导航，缺失时取 EPUB2 的 NCX；目录叶子按「文件 + 片段 id」定位到
 * block 起点。注音 `rt` / `rp` 不计入，只保留基字（日文小说常见）。
 */
import { posix } from "node:path";
import { normalizeDocumentText } from "../documentEncoding";
import type {
  DocumentBlock,
  DocumentStructureEntry,
  DocumentWarning,
  ExtractedDocument,
} from "../documentText";
import type { ZipArchiveReader } from "../zipArchiveReader";
import { localName, unknownEntityCollector, xmlTokens } from "./xmlTokens";

interface ManifestItem {
  href: string;
  mediaType: string;
  properties: string[];
}

interface TocLeaf {
  title: string;
  /** 已按目录文件所在目录解析成归档内路径 + 可选片段。 */
  path: string;
  fragment: string | null;
}

/** 这些元素的边界把行内缓冲切成 block。 */
const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "blockquote",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "section",
  "article",
  "ul",
  "ol",
  "tr",
  "td",
  "th",
  "table",
  "pre",
  "dd",
  "dt",
  "figcaption",
  "body",
]);
/** 整棵子树不进正文：`rt` / `rp` 是注音，`head` / `script` / `style` 不是内容。 */
const SKIPPED_TAGS = new Set(["head", "script", "style", "rt", "rp"]);

function decodePath(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** 把相对 href 解析成归档内路径，返回路径与片段。 */
function resolveHref(baseFile: string, href: string): { path: string; fragment: string | null } {
  const hashIndex = href.indexOf("#");
  const rawPath = hashIndex === -1 ? href : href.slice(0, hashIndex);
  const fragment = hashIndex === -1 ? null : decodePath(href.slice(hashIndex + 1)) || null;
  const path = rawPath
    ? posix.normalize(posix.join(posix.dirname(baseFile), decodePath(rawPath)))
    : baseFile;
  return { path, fragment };
}

async function readText(reader: ZipArchiveReader, name: string): Promise<string | null> {
  const exists = reader.entries().some((entry) => entry.name === name && !entry.isDirectory);
  if (!exists) return null;
  return (await reader.readEntry(name)).toString("utf8");
}

interface Opf {
  title?: string;
  author?: string;
  manifest: Map<string, ManifestItem>;
  spine: Array<{ idref: string; linear: boolean }>;
  ncxId?: string;
}

function parseOpf(xml: string, onUnknown: (entity: string) => void): Opf {
  const opf: Opf = { manifest: new Map(), spine: [] };
  let field: "title" | "author" | null = null;
  for (const token of xmlTokens(xml, onUnknown)) {
    if (token.type === "start") {
      const name = localName(token.name);
      field = null;
      if (name === "title") field = "title";
      else if (name === "creator") field = "author";
      else if (name === "item") {
        const id = token.attrs.id;
        const href = token.attrs.href;
        if (id !== undefined && href !== undefined) {
          opf.manifest.set(id, {
            href,
            mediaType: token.attrs["media-type"] ?? "",
            properties: (token.attrs.properties ?? "").split(/\s+/).filter(Boolean),
          });
        }
      } else if (name === "spine") {
        opf.ncxId = token.attrs.toc;
      } else if (name === "itemref" && token.attrs.idref !== undefined) {
        opf.spine.push({ idref: token.attrs.idref, linear: token.attrs.linear !== "no" });
      }
    } else if (token.type === "text" && field) {
      const value = token.text.trim();
      if (value && opf[field] === undefined) opf[field] = value;
    } else if (token.type === "end") {
      field = null;
    }
  }
  return opf;
}

/** EPUB3 导航文档：`epub:type` 含 `toc` 的 `nav`，取 `li` 里没有嵌套子项的 `a` 作叶子。 */
function parseNavToc(xml: string, navPath: string, onUnknown: (entity: string) => void): TocLeaf[] {
  const leaves: TocLeaf[] = [];
  let inToc = false;
  let navDepth = 0;
  const liStack: Array<{ link: { href: string; title: string } | null; hasChild: boolean }> = [];
  let anchor: { href: string; title: string } | null = null;
  const finishLi = (li: { link: { href: string; title: string } | null; hasChild: boolean }) => {
    if (li.link && !li.hasChild && li.link.title) {
      const resolved = resolveHref(navPath, li.link.href);
      leaves.push({ title: li.link.title, ...resolved });
    }
  };
  for (const token of xmlTokens(xml, onUnknown)) {
    if (token.type === "start") {
      const name = localName(token.name);
      if (name === "nav") {
        const types = (token.attrs["epub:type"] ?? token.attrs.type ?? "").split(/\s+/);
        if (!inToc && types.includes("toc") && !token.selfClosing) {
          inToc = true;
          navDepth = 1;
        } else if (inToc && !token.selfClosing) navDepth += 1;
      } else if (inToc && name === "li" && !token.selfClosing) {
        const parent = liStack[liStack.length - 1];
        if (parent) parent.hasChild = true;
        liStack.push({ link: null, hasChild: false });
      } else if (inToc && name === "a" && token.attrs.href !== undefined && !token.selfClosing) {
        anchor = { href: token.attrs.href, title: "" };
      }
    } else if (token.type === "text" || token.type === "cdata") {
      if (anchor) anchor.title += token.text;
    } else if (token.type === "end") {
      const name = localName(token.name);
      if (inToc && name === "a" && anchor) {
        const li = liStack[liStack.length - 1];
        const title = anchor.title.replace(/\s+/g, " ").trim();
        if (li && !li.link) li.link = { href: anchor.href, title };
        anchor = null;
      } else if (inToc && name === "li") {
        const li = liStack.pop();
        if (li) finishLi(li);
      } else if (name === "nav" && inToc) {
        navDepth -= 1;
        if (navDepth === 0) inToc = false;
      }
    }
  }
  return leaves;
}

/** EPUB2 NCX：没有嵌套 `navPoint` 的叶子。 */
function parseNcxToc(xml: string, ncxPath: string, onUnknown: (entity: string) => void): TocLeaf[] {
  const leaves: TocLeaf[] = [];
  const stack: Array<{ title: string; src: string | null; hasChild: boolean }> = [];
  let inLabelText = false;
  for (const token of xmlTokens(xml, onUnknown)) {
    if (token.type === "start") {
      const name = localName(token.name);
      if (name === "navPoint" && !token.selfClosing) {
        const parent = stack[stack.length - 1];
        if (parent) parent.hasChild = true;
        stack.push({ title: "", src: null, hasChild: false });
      } else if (name === "text" && stack.length > 0) {
        inLabelText = !token.selfClosing;
      } else if (name === "content" && stack.length > 0) {
        const top = stack[stack.length - 1];
        if (top && top.src === null) top.src = token.attrs.src ?? null;
      }
    } else if (token.type === "text") {
      const top = stack[stack.length - 1];
      if (inLabelText && top && !top.title) top.title = token.text.replace(/\s+/g, " ").trim();
    } else if (token.type === "end") {
      const name = localName(token.name);
      if (name === "text") inLabelText = false;
      else if (name === "navPoint") {
        const point = stack.pop();
        if (point && !point.hasChild && point.src && point.title) {
          leaves.push({ title: point.title, ...resolveHref(ncxPath, point.src) });
        }
      }
    }
  }
  return leaves;
}

interface ChapterBlocks {
  blocks: DocumentBlock[];
  /** 片段 id → 该元素起点对应的 block 下标（相对本文件）。 */
  anchors: Map<string, number>;
}

/** XHTML → blocks，并记录元素 id 对应的 block 起点。 */
function parseChapter(xml: string, onUnknown: (entity: string) => void): ChapterBlocks {
  const blocks: DocumentBlock[] = [];
  const anchors = new Map<string, number>();
  let buffer = "";
  let headingLevel: number | null = null;
  let skipDepth = 0;
  let preDepth = 0;
  const flush = () => {
    const text = normalizeDocumentText(buffer)
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .trim();
    buffer = "";
    if (!text) return;
    blocks.push(
      headingLevel !== null
        ? { kind: "heading", level: headingLevel, text }
        : { kind: "paragraph", text },
    );
  };
  for (const token of xmlTokens(xml, onUnknown)) {
    if (token.type === "start") {
      const name = localName(token.name).toLowerCase();
      if (skipDepth > 0) {
        if (!token.selfClosing) skipDepth += 1;
        continue;
      }
      if (SKIPPED_TAGS.has(name)) {
        if (!token.selfClosing) skipDepth = 1;
        continue;
      }
      const isBlock = BLOCK_TAGS.has(name);
      if (isBlock) flush();
      const id = token.attrs.id ?? (name === "a" ? token.attrs.name : undefined);
      if (id !== undefined && !anchors.has(id)) anchors.set(id, blocks.length);
      if (isBlock) {
        const heading = /^h([1-6])$/.exec(name);
        if (heading?.[1]) headingLevel = Number.parseInt(heading[1], 10);
        if (name === "pre" && !token.selfClosing) preDepth += 1;
      } else if (name === "br") {
        buffer += "\n";
      }
    } else if (token.type === "end") {
      const name = localName(token.name).toLowerCase();
      if (skipDepth > 0) {
        skipDepth -= 1;
        continue;
      }
      if (BLOCK_TAGS.has(name)) {
        flush();
        if (/^h[1-6]$/.test(name)) headingLevel = null;
        if (name === "pre") preDepth = Math.max(0, preDepth - 1);
      }
    } else if (skipDepth === 0) {
      buffer +=
        preDepth > 0 || token.type === "cdata" ? token.text : token.text.replace(/\s+/g, " ");
    }
  }
  flush();
  return { blocks, anchors };
}

export async function extractEpub(
  reader: ZipArchiveReader,
): Promise<Pick<ExtractedDocument, "blocks" | "structure" | "metadata" | "warnings">> {
  const entities = unknownEntityCollector();
  const container = await readText(reader, "META-INF/container.xml");
  if (container === null) throw new Error("epub_missing_container");
  let opfPath: string | null = null;
  for (const token of xmlTokens(container)) {
    if (token.type === "start" && localName(token.name) === "rootfile" && !opfPath) {
      opfPath = token.attrs["full-path"] ?? null;
    }
  }
  if (!opfPath) throw new Error("epub_missing_rootfile");
  opfPath = posix.normalize(decodePath(opfPath));
  const opfXml = await readText(reader, opfPath);
  if (opfXml === null) throw new Error("epub_missing_opf");
  const opf = parseOpf(opfXml, entities.onUnknown);

  const blocks: DocumentBlock[] = [];
  /** `路径` 或 `路径#片段` → 全局 block 下标。 */
  const positions = new Map<string, number>();
  const spinePaths = new Set<string>();
  for (const itemref of opf.spine) {
    if (!itemref.linear) continue;
    const item = opf.manifest.get(itemref.idref);
    if (!item) continue;
    const { path } = resolveHref(opfPath, item.href);
    if (spinePaths.has(path)) continue;
    const xml = await readText(reader, path);
    if (xml === null) continue;
    spinePaths.add(path);
    const base = blocks.length;
    positions.set(path, base);
    const chapter = parseChapter(xml, entities.onUnknown);
    for (const [id, index] of chapter.anchors) positions.set(`${path}#${id}`, base + index);
    blocks.push(...chapter.blocks);
  }

  let leaves: TocLeaf[] = [];
  const navItem = [...opf.manifest.values()].find((item) => item.properties.includes("nav"));
  if (navItem) {
    const navPath = resolveHref(opfPath, navItem.href).path;
    const navXml = await readText(reader, navPath);
    if (navXml !== null) leaves = parseNavToc(navXml, navPath, entities.onUnknown);
  }
  if (leaves.length === 0) {
    const ncxItem =
      (opf.ncxId !== undefined ? opf.manifest.get(opf.ncxId) : undefined) ??
      [...opf.manifest.values()].find((item) => item.mediaType === "application/x-dtbncx+xml");
    if (ncxItem) {
      const ncxPath = resolveHref(opfPath, ncxItem.href).path;
      const ncxXml = await readText(reader, ncxPath);
      if (ncxXml !== null) leaves = parseNcxToc(ncxXml, ncxPath, entities.onUnknown);
    }
  }

  const mapped: DocumentStructureEntry[] = [];
  let unmapped = 0;
  for (const leaf of leaves) {
    const key = leaf.fragment ? `${leaf.path}#${leaf.fragment}` : leaf.path;
    const index = positions.get(key);
    if (index === undefined || blocks.length === 0) {
      unmapped += 1;
      continue;
    }
    mapped.push({
      title: leaf.title,
      blockIndex: Math.min(index, blocks.length - 1),
      source: "toc",
    });
  }

  const warnings: DocumentWarning[] = [];
  const entityWarning = entities.warning();
  if (entityWarning) warnings.push(entityWarning);
  if (unmapped > 0) warnings.push({ code: "toc_unmapped_entries", detail: { count: unmapped } });

  const metadata: ExtractedDocument["metadata"] = {};
  if (opf.title) metadata.title = opf.title;
  if (opf.author) metadata.author = opf.author;
  return { blocks, structure: mapped.length >= 2 ? mapped : null, metadata, warnings };
}
