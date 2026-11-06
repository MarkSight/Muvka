/**
 * 最小 XML 词法器（D-603）：只产出开始标签（含属性）、结束标签、文本与 CDATA。
 *
 * 安全面：注释、处理指令与 DOCTYPE 整段跳过，**从不解析或展开外部实体与 DOCTYPE 内实体**，
 * 所以对外部实体注入天然免疫，没有需要配置的开关。预定义实体、数字字符引用与电子书常见的
 * HTML 命名实体按内置表解码；未知实体原样保留并回报。格式不良（标签不闭合）按宽松规则继续。
 */

export type XmlToken =
  | { type: "start"; name: string; attrs: Record<string, string>; selfClosing: boolean }
  | { type: "end"; name: string }
  | { type: "text"; text: string }
  | { type: "cdata"; text: string };

import type { DocumentWarning } from "../documentText";

/** XML 预定义实体加电子书常见的 HTML 命名实体（约 30 个常用项）。 */
const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  middot: "·",
  bull: "•",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  times: "×",
  divide: "÷",
  deg: "°",
  sect: "§",
  para: "¶",
  shy: "­",
  zwj: "‍",
  zwnj: "‌",
};

/** 解码文本里的实体；`onUnknown` 在遇到未知命名实体时回调，并原样保留该实体。 */
export function decodeXmlEntities(text: string, onUnknown?: (entity: string) => void): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z][A-Za-z0-9]*);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const code =
        body[1] === "x" || body[1] === "X"
          ? Number.parseInt(body.slice(2), 16)
          : Number.parseInt(body.slice(1), 10);
      const valid =
        Number.isFinite(code) &&
        code > 0 &&
        code <= 0x10ffff &&
        !(code >= 0xd800 && code <= 0xdfff);
      return valid ? String.fromCodePoint(code) : whole;
    }
    const known = NAMED_ENTITIES[body];
    if (known !== undefined) return known;
    onUnknown?.(body);
    return whole;
  });
}

function parseAttributes(
  source: string,
  onUnknown?: (entity: string) => void,
): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1];
    if (name === undefined) continue;
    attrs[name] = decodeXmlEntities(match[2] ?? match[3] ?? match[4] ?? "", onUnknown);
  }
  return attrs;
}

/** 跳过 DOCTYPE：内部子集的方括号里可以有 `>`，按括号深度找结尾；不展开其中任何实体。 */
function skipDoctype(source: string, from: number): number {
  let depth = 0;
  for (let i = from; i < source.length; i += 1) {
    const char = source[i];
    if (char === "[") depth += 1;
    else if (char === "]") depth = Math.max(0, depth - 1);
    else if (char === ">" && depth === 0) return i + 1;
  }
  return source.length;
}

/** 去掉命名空间前缀，`w:p` → `p`。 */
export function localName(name: string): string {
  const index = name.indexOf(":");
  return index === -1 ? name : name.slice(index + 1);
}

export function* xmlTokens(
  source: string,
  onUnknownEntity?: (entity: string) => void,
): Generator<XmlToken> {
  let position = 0;
  const length = source.length;
  while (position < length) {
    const open = source.indexOf("<", position);
    if (open === -1) {
      yield { type: "text", text: decodeXmlEntities(source.slice(position), onUnknownEntity) };
      return;
    }
    if (open > position) {
      yield {
        type: "text",
        text: decodeXmlEntities(source.slice(position, open), onUnknownEntity),
      };
    }
    if (source.startsWith("<!--", open)) {
      const close = source.indexOf("-->", open + 4);
      position = close === -1 ? length : close + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", open)) {
      const close = source.indexOf("]]>", open + 9);
      yield { type: "cdata", text: source.slice(open + 9, close === -1 ? length : close) };
      position = close === -1 ? length : close + 3;
      continue;
    }
    if (source.startsWith("<?", open)) {
      const close = source.indexOf("?>", open + 2);
      position = close === -1 ? length : close + 2;
      continue;
    }
    if (source.startsWith("<!", open)) {
      position = skipDoctype(source, open + 2);
      continue;
    }
    // 属性值里可以含 `>`，按引号状态找标签结尾。
    let quote = "";
    let close = -1;
    for (let i = open + 1; i < length; i += 1) {
      const char = source[i];
      if (quote) {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === ">") {
        close = i;
        break;
      }
    }
    if (close === -1) {
      // 标签未结束：残余当文本，不抛错。
      yield { type: "text", text: decodeXmlEntities(source.slice(open), onUnknownEntity) };
      return;
    }
    const inner = source.slice(open + 1, close);
    position = close + 1;
    if (inner.startsWith("/")) {
      yield { type: "end", name: inner.slice(1).trim() };
      continue;
    }
    const selfClosing = inner.endsWith("/");
    const body = selfClosing ? inner.slice(0, -1) : inner;
    const nameMatch = /^\s*([^\s/>]+)/.exec(body);
    if (!nameMatch?.[1]) continue;
    yield {
      type: "start",
      name: nameMatch[1],
      attrs: parseAttributes(body.slice(nameMatch[0].length), onUnknownEntity),
      selfClosing,
    };
  }
}

/** 收集一次抽取里遇到的未知实体，最后合成一条 `unknown_entity` 警告（同名实体只记一次）。 */
export function unknownEntityCollector(): {
  onUnknown: (entity: string) => void;
  warning: () => DocumentWarning | null;
} {
  const seen = new Set<string>();
  return {
    onUnknown: (entity) => {
      seen.add(entity);
    },
    warning: () =>
      seen.size === 0
        ? null
        : { code: "unknown_entity", detail: { entities: [...seen].slice(0, 20) } },
  };
}
