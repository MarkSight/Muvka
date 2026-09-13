export type AssetKind = "asset" | "derived_asset";

export interface AssetMention {
  assetId: string;
  assetKind: AssetKind;
}

export interface StoryboardAssetRef extends AssetMention {
  order: number;
}

export interface AssetMentionCatalogItem extends AssetMention {
  name: string;
  type: string;
}

export type AssetMentionDisplayPart =
  | { type: "text"; text: string }
  | { type: "mention"; text: string; assetId: string; assetKind: AssetKind };

export interface AssetMentionParseResult {
  refs: AssetMention[];
  unresolved: string[];
}

const ASSET_MENTION_RE = /@\[asset:([^\]]+)\]/g;
const LEADING_IMAGE_LABEL_RE = /^(?:\s*@图\d+\s*为[^,@，\n]+(?:\s+|[,，]\s*))*[,，]?\s*/;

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
 * A storyboard reference as the authoring layer knows it: the LLM-facing
 * positional token (`@图1`) plus every plain-text name that should resolve to
 * the same linked asset — the asset's own catalog name AND, for a derived
 * variant, its base identity name (so a script that writes the character name
 * "王大锤" binds to its linked derived "背包版").
 */
export interface StoryboardReferenceAlias {
  token: string;
  assetId: string;
  names: string[];
}

const POSITIONAL_TOKEN_RE = /@图\d+/g;

/**
 * Rewrite a storyboard prompt fragment into the ONE canonical reference format
 * (`@[asset:ID]`) used everywhere else in the product. Deterministic, never
 * LLM-dependent: positional `@图N` tokens map by exact token; plain-text asset
 * names (and derived base names) map by longest-first replacement so a
 * character mentioned by name becomes a real, highlightable reference. Idempotent
 * — text already in `@[asset:ID]` form is left untouched (the ID carries no
 * asset name, so the name pass cannot re-hit it).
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

function findCatalogItem(
  token: string,
  catalog: AssetMentionCatalogItem[],
): AssetMentionCatalogItem | undefined {
  return catalog.find((item) => item.assetId === token || item.name === token);
}

function pushUnique(refs: AssetMention[], ref: AssetMention): void {
  if (!refs.some((r) => r.assetId === ref.assetId && r.assetKind === ref.assetKind)) {
    refs.push(ref);
  }
}

function pushTextPart(parts: AssetMentionDisplayPart[], text: string): void {
  if (!text) return;
  const previous = parts.at(-1);
  if (previous?.type === "text") previous.text += text;
  else parts.push({ type: "text", text });
}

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
