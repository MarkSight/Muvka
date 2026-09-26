/**
 * 在旧分镜字段和新资产标记之间解析、规范化资产引用。
 * 保留未解析项供调用方提示数据问题，并统一去重后的引用顺序。
 */
/** 资产引用支持的持久化类别。 */
export type AssetKind = "asset" | "derived_asset";

/** 以 id 和类别共同标识资产；同 id 的基础资产与变体仍是不同引用。 */
export interface AssetMention {
  assetId: string;
  assetKind: AssetKind;
}

/** 分镜中带有原始顺序的资产引用。 */
export interface StoryboardAssetRef extends AssetMention {
  order: number;
}

/** 解析引用时用于 id 和名称匹配的目录项。 */
export interface AssetMentionCatalogItem extends AssetMention {
  name: string;
  type: string;
}

/** 展示层可渲染的普通文本片段或资产链接片段。 */
export type AssetMentionDisplayPart =
  | { type: "text"; text: string }
  | { type: "mention"; text: string; assetId: string; assetKind: AssetKind };

/** refs 按首次出现去重排列；unresolved 保留首次遇到的目录外 token。 */
export interface AssetMentionParseResult {
  refs: AssetMention[];
  unresolved: string[];
}

const ASSET_MENTION_RE = /@\[asset:([^\]]+)\]/g;
const LEADING_IMAGE_LABEL_RE = /^(?:\s*@图\d+\s*为[^,@，\n]+(?:\s+|[,，]\s*))*[,，]?\s*/;

/** 解析文本中的规范资产 token；同一引用只返回一次，未知 token 按首次出现顺序保留。 */
export function parseAssetMentions(
  text: string,
  catalog: AssetMentionCatalogItem[] = [],
): AssetMentionParseResult {
  const refs: AssetMention[] = [];
  const unresolved: string[] = [];
  for (const match of text.matchAll(ASSET_MENTION_RE)) {
    const token = (match[1] ?? "").trim();
    if (!token) continue;
    const item = findCatalogItem(token, catalog);
    if (!item) {
      if (!unresolved.includes(token)) unresolved.push(token);
      continue;
    }
    pushUnique(refs, { assetId: item.assetId, assetKind: item.assetKind });
  }
  return { refs, unresolved };
}

/** 先扫描分镜的兼容引用数组，再扫描提示词文本；按首次命中顺序去重并编号。 */
export function resolveStoryboardAssetRefs(
  row: Record<string, unknown>,
  catalog: AssetMentionCatalogItem[] = [],
): { refs: StoryboardAssetRef[]; unresolved: string[] } {
  const refs: AssetMention[] = [];
  const unresolved: string[] = [];
  for (const value of [
    row.assetRefs,
    row.assetIds,
    row.relatedAssetIds,
    row.associateAssetsIds,
    row.associatedAssetsIds,
    row.assets,
  ]) {
    const resolved = resolveRefList(value, catalog);
    for (const ref of resolved.refs) pushUnique(refs, ref);
    for (const token of resolved.unresolved) {
      if (!unresolved.includes(token)) unresolved.push(token);
    }
  }

  for (const field of [row.visualPrompt, row.prompt, row.videoDesc]) {
    if (typeof field !== "string") continue;
    const parsed = parseAssetMentions(field, catalog);
    for (const ref of parsed.refs) pushUnique(refs, ref);
    for (const token of parsed.unresolved) {
      if (!unresolved.includes(token)) unresolved.push(token);
    }
  }

  return {
    refs: refs.map((ref, order) => ({ ...ref, order })),
    unresolved,
  };
}

/**
 * 编写层用于关联分镜引用的数据：模型看到的位置 token（如 `@图1`）及可映射到同一资产的名称。
 * 变体同时带上自身名称和基础资产名称，使剧本中的角色名仍能关联到已选变体。
 */
export interface StoryboardReferenceAlias {
  token: string;
  assetId: string;
  names: string[];
}

const POSITIONAL_TOKEN_RE = /@图\d+/g;

/**
 * 将分镜提示词转换为产品统一使用的 `@[asset:ID]` 引用格式，不依赖模型输出。
 * 位置 token 按完整 token 匹配；名称按最长优先替换，避免短名称截断较长名称。
 * 已规范化的 token 不含资产名称，因此重复调用不会再次命中名称替换。
 */
export function canonicalizeStoryboardReferences(
  text: string,
  refs: StoryboardReferenceAlias[],
): string {
  if (!text) return text;
  const tokenToId = new Map(refs.filter((ref) => ref.token).map((ref) => [ref.token, ref.assetId]));
  let result = text.replace(POSITIONAL_TOKEN_RE, (match) => {
    const id = tokenToId.get(match);
    return id ? `@[asset:${id}]` : match;
  });
  const nameEntries = refs
    .flatMap((ref) => ref.names.filter(Boolean).map((name) => ({ name, assetId: ref.assetId })))
    .sort((a, b) => b.name.length - a.name.length);
  for (const { name, assetId } of nameEntries) {
    result = result.split(name).join(`@[asset:${assetId}]`);
  }
  return result;
}

/** 为图片生成恢复模型可读的位置标签，并返回与标签顺序一致的资产名称。 */
export function compileStoryboardImagePrompt({
  prompt,
  refs,
  catalog,
}: {
  prompt: string;
  refs: StoryboardAssetRef[];
  catalog: AssetMentionCatalogItem[];
}): { prompt: string; labels: string[] } {
  const ordered = [...refs].sort((a, b) => a.order - b.order);
  const byId = new Map(catalog.map((item) => [item.assetId, item]));
  const byName = new Map(catalog.map((item) => [item.name, item]));
  const labels = ordered.map((ref) => byId.get(ref.assetId)?.name ?? ref.assetId);
  const labelPrefix = ordered
    .map((ref, index) => {
      const item = byId.get(ref.assetId);
      const name = item?.name ?? ref.assetId;
      return `@图${index + 1} 为${name}${assetTypeLabel(item?.type ?? "")}`;
    })
    .join(" ");
  const indexById = new Map(ordered.map((ref, index) => [ref.assetId, index + 1]));
  const body = prompt
    .replace(LEADING_IMAGE_LABEL_RE, "")
    .replace(ASSET_MENTION_RE, (_all, raw: string) => {
      const token = String(raw ?? "").trim();
      const item = byId.get(token) ?? byName.get(token);
      const index = item ? indexById.get(item.assetId) : undefined;
      return index ? `@图${index}` : `@[asset:${token}]`;
    })
    .trim();
  return {
    prompt: labelPrefix ? `${labelPrefix}, ${body}` : body,
    labels,
  };
}

/** 把文本中的资产 token 转成展示片段；未知 token 保留为普通文本。 */
export function renderAssetMentionParts(
  text: string,
  catalog: AssetMentionCatalogItem[] = [],
): AssetMentionDisplayPart[] {
  const parts: AssetMentionDisplayPart[] = [];
  let last = 0;
  for (const match of text.matchAll(ASSET_MENTION_RE)) {
    const start = match.index ?? 0;
    if (start > last) pushTextPart(parts, text.slice(last, start));
    const token = (match[1] ?? "").trim();
    const item = findCatalogItem(token, catalog);
    if (item) {
      parts.push({
        type: "mention",
        text: item.name,
        assetId: item.assetId,
        assetKind: item.assetKind,
      });
    } else {
      pushTextPart(parts, token);
    }
    last = start + match[0].length;
  }
  if (last < text.length) pushTextPart(parts, text.slice(last));
  return parts;
}

/** 按优先类别解析 id 或名称；优先匹配指定类别，失败后再兼容查找。 */
export function resolveAssetLabel(
  token: string,
  assetKind: string | undefined,
  catalog: AssetMentionCatalogItem[] = [],
): (AssetMentionCatalogItem & { assetKind: AssetKind }) | undefined {
  const preferredKind = assetKind === "derived_asset" ? "derived_asset" : "asset";
  return (
    catalog.find(
      (item) => item.assetKind === preferredKind && (item.assetId === token || item.name === token),
    ) ?? findCatalogItem(token, catalog)
  );
}

/** 解析旧字段中的引用数组，并收集无法匹配的非空字符串。 */
function resolveRefList(
  value: unknown,
  catalog: AssetMentionCatalogItem[],
): AssetMentionParseResult {
  if (!Array.isArray(value)) return { refs: [], unresolved: [] };
  const refs: AssetMention[] = [];
  const unresolved: string[] = [];
  for (const entry of value) {
    const ref = refFromEntry(entry, catalog);
    if (ref) pushUnique(refs, ref);
    else if (typeof entry === "string" && entry.trim()) unresolved.push(entry.trim());
  }
  return { refs, unresolved };
}

/** 兼容字符串与对象两种旧数据形态；目录缺项时对象仍可提供资产 id。 */
function refFromEntry(entry: unknown, catalog: AssetMentionCatalogItem[]): AssetMention | null {
  if (typeof entry === "string") {
    const item = findCatalogItem(entry, catalog);
    return item ? { assetId: item.assetId, assetKind: item.assetKind } : null;
  }
  if (!entry || typeof entry !== "object") return null;
  const data = entry as Record<string, unknown>;
  const token = typeof data.assetId === "string" ? data.assetId : undefined;
  if (!token) return null;
  const item = findCatalogItem(token, catalog);
  if (item) return { assetId: item.assetId, assetKind: item.assetKind };
  const assetKind = data.assetKind === "derived_asset" ? "derived_asset" : "asset";
  return { assetId: token, assetKind };
}

/** 目录匹配同时接受稳定 id 和可读名称。 */
function findCatalogItem(
  token: string,
  catalog: AssetMentionCatalogItem[],
): AssetMentionCatalogItem | undefined {
  return catalog.find((item) => item.assetId === token || item.name === token);
}

/** 按 id 与类别共同去重，避免同 id 的资产和变体被混为一项。 */
function pushUnique(refs: AssetMention[], ref: AssetMention): void {
  if (!refs.some((r) => r.assetId === ref.assetId && r.assetKind === ref.assetKind)) {
    refs.push(ref);
  }
}

/** 合并相邻普通文本片段，避免展示树被无意义地切碎。 */
function pushTextPart(parts: AssetMentionDisplayPart[], text: string): void {
  if (!text) return;
  const previous = parts.at(-1);
  if (previous?.type === "text") previous.text += text;
  else parts.push({ type: "text", text });
}

/** 将目录中的资产类型映射为提示词中的简短中文类别。 */
function assetTypeLabel(type: string): string {
  switch (type) {
    case "character":
    case "role":
      return "角色";
    case "scene":
      return "场景";
    case "prop":
    case "tool":
      return "道具";
    case "clip":
      return "片段";
    case "audio":
      return "音频";
    default:
      return "";
  }
}
