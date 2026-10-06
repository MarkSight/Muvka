/**
 * 制作页候选「采用」与相关纯逻辑：采用时遇到视觉门警告的确认流、分镜引用但不在本集资产清单里的资产、
 * 视频轨提交后的时长调整计数。
 *
 * owner：`page.tsx` 的资产面板、分镜表与视频轨面板共用；请求函数与确认函数由调用方注入，所以这里没有 React，
 * 也不碰查询缓存（失效与错误展示归调用方）。
 * 路径与 `MediaCandidateStrip` 的批量采用一致：先走免确认的 PATCH，只有服务端回
 * `visual_gate_confirmation_required` 才弹确认，确认后走 `media-candidates/:id/select` 带严格 `confirmed`。
 */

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
