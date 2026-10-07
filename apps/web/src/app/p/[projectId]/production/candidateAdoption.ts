/**
 * 制作页候选「采用」与相关纯逻辑：采用时遇到视觉门警告的确认流、分镜引用但不在本集资产清单里的资产、
 * 视频轨提交后的时长调整计数。
 *
 * owner：`page.tsx` 的资产面板、分镜表与视频轨面板共用；请求函数与确认函数由调用方注入，所以这里没有 React，
 * 也不碰查询缓存（失效与错误展示归调用方）。
 * 路径与 `MediaCandidateStrip` 的批量采用一致：先走免确认的 PATCH，只有服务端回
 * `visual_gate_confirmation_required` 才弹确认，确认后走 `media-candidates/:id/select` 带严格 `confirmed`。
 */

import {
  orderForStoryboardWrite,
  selectRequiredVisualReferences,
} from "@/lib/storyboardVisualReferences";
import type { AssetMentionCatalogItem } from "@markartland/shared/assetMentions";

type Request = (path: string, init?: RequestInit & { json?: unknown }) => Promise<unknown>;

/** 采用的确认记录理由；服务端要求 actor 与 reason 都非空白才算一次确认。 */
const PAGE_ADOPT_REASON = "Adopted from the production page after confirming the visual check";

/** `api` 抛出的错误 message 即服务端 error code（见 `lib/api.ts`）。 */
function isGateConfirmationRequired(error: unknown): boolean {
  return error instanceof Error && error.message.includes("visual_gate_confirmation_required");
}

/**
 * 采用一个候选。返回 `adopted` 或 `cancelled`（用户在确认框里取消，此时没有再发请求）；
 * 其它失败原样抛出，由调用方的 `onError` 展示。
 */
export async function adoptCandidateWithGateConfirm(input: {
  request: Request;
  projectId: string;
  candidateId: string;
  confirm: () => Promise<boolean>;
}): Promise<"adopted" | "cancelled"> {
  const base = `/api/projects/${input.projectId}/media-candidates/${input.candidateId}`;
  try {
    await input.request(base, { method: "PATCH" });
    return "adopted";
  } catch (error) {
    if (!isGateConfirmationRequired(error)) throw error;
  }
  if (!(await input.confirm())) return "cancelled";
  await input.request(`${base}/select`, {
    method: "POST",
    json: { confirmed: true, actor: "user", reason: PAGE_ADOPT_REASON },
  });
  return "adopted";
}

/**
 * 采用一条视频候选（制作页视频轨）：先发一次不带确认的 POST `tracks/:trackId/candidates/:id/select`，
 * 服务端门没过会回 `visual_gate_confirmation_required`，此时弹确认框，确认后带 `confirmed` 与理由重提，
 * 由服务端把人工批准记成门决定。不走 PATCH tracks：那条路径的守卫有意拒绝人工直接换选中候选。
 * 返回 `adopted` 或 `cancelled`；其余失败原样抛出。
 */
export async function adoptTrackCandidateWithConfirm(input: {
  request: Request;
  projectId: string;
  trackId: string;
  candidateId: string;
  confirm: () => Promise<boolean>;
}): Promise<"adopted" | "cancelled"> {
  const path = `/api/projects/${input.projectId}/tracks/${input.trackId}/candidates/${input.candidateId}/select`;
  try {
    await input.request(path, { method: "POST", json: {} });
    return "adopted";
  } catch (error) {
    if (!isGateConfirmationRequired(error)) throw error;
  }
  if (!(await input.confirm())) return "cancelled";
  await input.request(path, {
    method: "POST",
    json: { confirmed: true, reason: PAGE_ADOPT_REASON },
  });
  return "adopted";
}

/**
 * 本集分镜引用到、却不在本集资产清单里的基础资产（取自项目全量资产，按引用出现顺序去重）。
 * 「选择全部未生成」要把它们并进来：分镜图生成依赖这些资产，漏掉就会在连续性准入处被挡。
 * 衍生资产引用不处理（它们随基础资产挂载进本集清单）。
 */
export function storyboardReferencedExtraAssets<A extends { id: string }>(
  episodeAssets: readonly A[],
  projectAssets: readonly A[],
  links: ReadonlyArray<{ assetId: string; assetKind?: string }>,
): A[] {
  const inEpisode = new Set(episodeAssets.map((asset) => asset.id));
  const byId = new Map(projectAssets.map((asset) => [asset.id, asset]));
  const extras: A[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if ((link.assetKind ?? "asset") !== "asset") continue;
    if (inEpisode.has(link.assetId) || seen.has(link.assetId)) continue;
    const asset = byId.get(link.assetId);
    if (!asset) continue;
    seen.add(link.assetId);
    extras.push(asset);
  }
  return extras;
}

/** `tracks/generate` 响应里被夹取到模型允许时长的轨道数；缺省或格式不对按 0 处理。 */
export function durationAdjustmentCount(response: unknown): number {
  const adjustments = (response as { durationAdjustments?: unknown } | null)?.durationAdjustments;
  return Array.isArray(adjustments) ? adjustments.length : 0;
}

/**
 * 轨道是否仍算「无视频」（批量「选择全部未生成视频」的依据）：有提示词，且既没有选中候选、
 * 也没有任何已成功的候选。成功候选不会自动成为选中（候选不覆盖、采用是显式动作），
 * 只看 `selectedCandidateId` 会让已有成品的轨道被反复重新提交。
 */
export function isTrackVideoUngenerated(
  track: { prompt: string; selectedCandidateId: string | null },
  candidates: ReadonlyArray<{ state: string }>,
): boolean {
  if (!track.prompt || track.selectedCandidateId) return false;
  return !candidates.some((candidate) => candidate.state === "succeeded");
}

/** 分镜挂接行（客户端形状）；`order` 即 `storyboard_assets.ord`。 */
interface StoryboardLink {
  assetId: string;
  assetKind?: string;
  order: number;
}

const linkKey = (link: { assetId: string; assetKind?: string }) =>
  `${link.assetKind ?? "asset"}:${link.assetId}`;

function typedCandidates<L extends StoryboardLink>(
  links: readonly L[],
  catalog: readonly AssetMentionCatalogItem[],
) {
  const typeByKey = new Map(
    catalog.map((item) => [`${item.assetKind}:${item.assetId}`, item.type]),
  );
  return links.map((link) => ({
    link,
    assetId: link.assetId,
    type: typeByKey.get(linkKey(link)) ?? null,
    ord: link.order,
  }));
}

/**
 * 分镜表资产列的角色划分：必需视觉参考（图参考）与提及。
 * 判定直接复用服务端解析同一函数 `selectRequiredVisualReferences`，两边不会各算各的；结果按 `order` 排列。
 */
export function classifyStoryboardAssetLinks<L extends StoryboardLink>(
  links: readonly L[],
  catalog: readonly AssetMentionCatalogItem[],
): Array<{ link: L; role: "image" | "mention" }> {
  const candidates = typedCandidates(links, catalog);
  const required = new Set(selectRequiredVisualReferences(candidates).required);
  return [...candidates]
    .sort((left, right) => left.ord - right.ord)
    .map((candidate) => ({
      link: candidate.link,
      role: required.has(candidate) ? "image" : "mention",
    }));
}

/**
 * 「设为图参考」：把指定挂接提到最前并按写入规则（场景优先，其次角色）排序，返回新的资产 id 顺序，
 * 用于 PATCH `associatedAssetsIds`。提升后它仍不是必需视觉参考（例如道具排在场景与角色之后）时返回 null，
 * 调用方据此不显示按钮，避免点了没效果。
 */
export function promoteStoryboardAssetToImageReference<L extends StoryboardLink>(
  links: readonly L[],
  assetId: string,
  catalog: readonly AssetMentionCatalogItem[],
): string[] | null {
  const sorted = typedCandidates(links, catalog).sort((left, right) => left.ord - right.ord);
  const target = sorted.find((candidate) => candidate.assetId === assetId);
  if (!target) return null;
  const reordered = orderForStoryboardWrite([
    target,
    ...sorted.filter((candidate) => candidate !== target),
  ]).map((candidate, index) => ({ ...candidate, ord: index }));
  const picked = selectRequiredVisualReferences(reordered).required;
  if (!picked.some((candidate) => candidate.assetId === assetId)) return null;
  const before = selectRequiredVisualReferences(sorted).required;
  if (before.some((candidate) => candidate.assetId === assetId)) return null;
  return reordered.map((candidate) => candidate.assetId);
}

/**
 * 资产列与提示词里还没有名字的资产 id（目录里查不到）：挂接行 + 提示词文本里裸写 / 规范 token 的 `ast_…`。
 * 页面据此决定要不要读项目全量资产，并把它作为查询键的一部分——缺口变了就重新取，
 * 不会被 5 分钟 staleTime 的旧缓存（取于这些资产创建之前）卡住（第 5 轮真实数据 F-102 复发）。
 */
export function findUnnamedAssetIds(
  links: readonly StoryboardLink[],
  texts: readonly string[],
  catalog: readonly AssetMentionCatalogItem[],
): string[] {
  const known = new Set(catalog.map((item) => item.assetId));
  const missing = new Set<string>();
  for (const link of links) if (!known.has(link.assetId)) missing.add(link.assetId);
  for (const text of texts) {
    for (const match of text.matchAll(/ast_[A-Za-z0-9]+/g)) {
      if (!known.has(match[0])) missing.add(match[0]);
    }
  }
  return [...missing].sort();
}

/** 合并两份提及目录（前者优先），同一资产只保留一项。 */
export function mergeAssetMentionCatalogs(
  primary: readonly AssetMentionCatalogItem[],
  extra: readonly AssetMentionCatalogItem[],
): AssetMentionCatalogItem[] {
  const seen = new Set<string>();
  const merged: AssetMentionCatalogItem[] = [];
  for (const item of [...primary, ...extra]) {
    const key = `${item.assetKind}:${item.assetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

/**
 * 把提示词里裸写的 `ast_…` / `@ast_…` 换成规范提及 token，渲染时才显示资产名；
 * 目录里没有的 id 保持原样（不凭空编名）。已是 `@[asset:…]` 的 token 不处理。
 */
export function canonicalizeBareAssetIds(
  text: string,
  catalog: readonly AssetMentionCatalogItem[],
): string {
  const known = new Set(catalog.map((item) => item.assetId));
  return text.replace(/(?<![\w:])@?(ast_[A-Za-z0-9_]+)/g, (match, id: string) =>
    known.has(id) ? `@[asset:${id}]` : match,
  );
}

/** 提示词 JSON 里 `shot` 下会展示的段落键，顺序即展示顺序。 */
const PROMPT_SHOT_SECTIONS = [
  "scene_and_framing",
  "subject_and_action",
  "lighting",
  "style",
] as const;

export type PromptShotSection = (typeof PROMPT_SHOT_SECTIONS)[number];

// 只认带下划线的枚举值：wide / full / medium 是普通英文词，替换会误伤正文；展示时换成本地化景别名。
const SHOT_SIZE_TOKEN = /\b(extreme_wide|medium_close|close_up|extreme_close_up)\b/g;

/** 提示词 JSON 顶层已知字段（`shot` 另行展开），顺序即展示顺序；`negative` 固定排在最后。 */
const PROMPT_TOP_SECTIONS = ["role", "character_reference", "continuity_rules"] as const;

export type PromptTopSection = (typeof PROMPT_TOP_SECTIONS)[number] | "negative";

/** 把任意 JSON 值压成纯文本：只保留值，不输出括号、引号与键名（键名可能是内部字段，不能直接给用户看）。 */
function promptValueText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(promptValueText).filter(Boolean).join("; ");
  if (value && typeof value === "object") {
    return Object.values(value).map(promptValueText).filter(Boolean).join("; ");
  }
  return "";
}

/** 前缀文本里单独成段（以 `；` 分隔）时会被换成本地化文案的景别 / 运镜枚举值。 */
const PROMPT_ENUM_TOKENS = new Set([
  "extreme_wide",
  "wide",
  "full",
  "medium",
  "medium_close",
  "close_up",
  "extreme_close_up",
  "static",
  "pan_left",
  "pan_right",
  "tilt_up",
  "tilt_down",
  "push_in",
  "pull_out",
  "tracking",
  "handheld",
  "crane",
  "orbit",
  "zoom_in",
  "zoom_out",
]);

type PromptDisplayOptions = {
  headings: Record<PromptShotSection, string>;
  topHeadings: Record<PromptTopSection, string>;
  genericHeading: string;
  shotSizeText: (value: string) => string;
  /** 景别 / 运镜枚举值的本地化；缺省时前缀文本不做枚举替换。 */
  enumText?: (value: string) => string;
};

/** 把解析后的提示词 JSON 对象转成「标题: 正文」行；没有任何非空内容时返回空数组。 */
function formatPromptObject(top: Record<string, unknown>, options: PromptDisplayOptions): string[] {
  const lines: string[] = [];
  const push = (heading: string, value: unknown) => {
    const body = promptValueText(value).replace(SHOT_SIZE_TOKEN, (token) =>
      options.shotSizeText(token),
    );
    if (body) lines.push(`${heading}: ${body}`);
  };
  const known = new Set<string>([...PROMPT_TOP_SECTIONS, "shot", "negative"]);
  push(options.topHeadings.role, top.role);
  const shot = top.shot;
  if (shot && typeof shot === "object" && !Array.isArray(shot)) {
    const shotRecord = shot as Record<string, unknown>;
    for (const key of PROMPT_SHOT_SECTIONS) push(options.headings[key], shotRecord[key]);
    for (const [key, value] of Object.entries(shotRecord)) {
      if (!(PROMPT_SHOT_SECTIONS as readonly string[]).includes(key)) {
        push(options.genericHeading, value);
      }
    }
  } else {
    push(options.genericHeading, shot);
  }
  push(options.topHeadings.character_reference, top.character_reference);
  push(options.topHeadings.continuity_rules, top.continuity_rules);
  for (const [key, value] of Object.entries(top)) {
    if (!known.has(key)) push(options.genericHeading, value);
  }
  push(options.topHeadings.negative, top.negative);
  return lines;
}

/** 前缀文本按行、按 `；` 切段，只替换整段恰好是枚举值的部分，避免误伤正文里的普通英文词。 */
function localizePromptPrefix(prefix: string, enumText?: (value: string) => string): string {
  if (!enumText) return prefix;
  return prefix
    .split("\n")
    .map((line) =>
      line
        .split("；")
        .map((part) => (PROMPT_ENUM_TOKENS.has(part.trim()) ? enumText(part.trim()) : part))
        .join("；"),
    )
    .join("\n");
}

/**
 * 分镜提示词的展示文本：`storyboards.visual_prompt` 实际是「文字前缀 + 送模型的 JSON 块」的组合
 * （也可能只有 JSON、只有文字）。JSON 含 `shot.scene_and_framing`、`character_reference`、
 * `continuity_rules`、`negative` 等键，直接渲染会露出原始键名与 JSON 符号。
 * 这里从左到右找第一个「一直延伸到文本末尾且能解析成对象」的 `{`：前缀原样保留（仅替换整段枚举值），
 * JSON 部分转成「本地化标题: 正文」逐行文本，未知字段用通用标题只显示值，负向约束固定放最后。
 * 找不到可解析的 JSON 对象时返回原文（前缀里的枚举值仍会本地化）。不改存储，也不改送模型的内容。
 */
export function formatVisualPromptForDisplay(raw: string, options: PromptDisplayOptions): string {
  for (let index = raw.indexOf("{"); index !== -1; index = raw.indexOf("{", index + 1)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.slice(index).trim());
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const lines = formatPromptObject(parsed as Record<string, unknown>, options);
    if (lines.length === 0) continue;
    const prefix = localizePromptPrefix(raw.slice(0, index), options.enumText).trimEnd();
    return prefix ? `${prefix}\n${lines.join("\n")}` : lines.join("\n");
  }
  return localizePromptPrefix(raw, options.enumText);
}
