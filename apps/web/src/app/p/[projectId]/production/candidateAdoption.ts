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
