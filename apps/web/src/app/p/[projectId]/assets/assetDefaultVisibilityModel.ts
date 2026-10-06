/**
 * 资产库按剧集视图的分组规则：把项目库的 id 并集拆成「本集已用」与「项目资源库」两组。
 *
 * 纯函数，不发请求；输入是资产接口返回的 `links`（本集挂载）与项目库 id 并集（显式挂载 ∪
 * `projectDefaultVisible`）。资产与派生资产各自判定，派生资产不随它的 base 资产一起归入已用。
 */

/** 一行 `script_episode_assets` 挂接：把资产挂到某个剧集上。 */
export interface EpisodeAssetLink {
  /** join 行自身的 id，不是资产 id。 */
  id: string;
  /** 指向 assets（`asset`）还是 derivedAssets（`derived_asset`）。 */
  assetKind: "asset" | "derived_asset";
  assetId: string;
}

/** 分组结果：两组的 id 都保持传入数组的原始顺序，供 UI 稳定排序。 */
export interface EpisodeAssetGroups {
  /** 本集显式挂载的资产。 */
  used: { assets: string[]; derivedAssets: string[] };
  /** 项目库里其余默认可见的资产。 */
  library: { assets: string[]; derivedAssets: string[] };
}

/**
 * 按剧集挂载关系把项目库 id 并集拆成 used / library 两组。
 *
 * 一个 id 同时是显式挂载与默认可见时只出现在 `used`：显式挂载赢过去重。未出现在 `baseIds` /
 * `derivedIds` 里的挂载 id 会被丢弃（资产已删或不属于本项目）。
 */
export function splitEpisodeAssetIds(
  links: EpisodeAssetLink[],
  baseIds: string[],
  derivedIds: string[],
): EpisodeAssetGroups {
  const usedAssets = new Set<string>();
  const usedDerived = new Set<string>();
  for (const link of links) {
    if (link.assetKind === "asset") usedAssets.add(link.assetId);
    else usedDerived.add(link.assetId);
  }
  return {
    used: {
      assets: baseIds.filter((id) => usedAssets.has(id)),
      derivedAssets: derivedIds.filter((id) => usedDerived.has(id)),
    },
    library: {
      assets: baseIds.filter((id) => !usedAssets.has(id)),
      derivedAssets: derivedIds.filter((id) => !usedDerived.has(id)),
    },
  };
}

/** 跨类别选择只需要的资产字段：类型与「有没有产物」的两个路径。 */
export interface UngeneratedCandidate {
  id: string;
  type: string;
  generatedImagePath: string | null;
  filePath: string | null;
}

/** 未生成判定：既没有生成图也没有结果文件，两个字段都为 `null` 才算。 */
export function isUngeneratedAsset(
  asset: Pick<UngeneratedCandidate, "generatedImagePath" | "filePath">,
) {
  return asset.generatedImagePath == null && asset.filePath == null;
}

/**
 * 跨类别「选择全部未生成」的候选 id：只看 `types` 里的类别（标签条当前可见的类别），
 * 已有活动生成任务的资产（`isBusy`）不选，避免重复派发。顺序保持传入顺序。
 */
export function selectableUngeneratedIds(
  assets: readonly UngeneratedCandidate[],
  isBusy: (assetId: string) => boolean,
  types: readonly string[],
): string[] {
  return assets
    .filter((asset) => types.includes(asset.type) && isUngeneratedAsset(asset) && !isBusy(asset.id))
    .map((asset) => asset.id);
}

/** 每个可见类别里可选的未生成数量，标签条据此显示数量徽标；没有未生成的类别也给 0。 */
export function ungeneratedCountsByType(
  assets: readonly UngeneratedCandidate[],
  isBusy: (assetId: string) => boolean,
  types: readonly string[],
): Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(types.map((type) => [type, 0]));
  for (const asset of assets) {
    if (types.includes(asset.type) && isUngeneratedAsset(asset) && !isBusy(asset.id)) {
      counts[asset.type] = (counts[asset.type] ?? 0) + 1;
    }
  }
  return counts;
}

/** 「选择全部未生成」不可用的原因：全部类别都已生成，或剩下的未生成资产都已有任务在跑。 */
export type SelectAllDisabledReason = "none_ungenerated" | "all_busy";

/** 可用时返回 null；不可用时说明原因，让界面不再沉默禁用。 */
export function selectAllUngeneratedDisabledReason(
  assets: readonly UngeneratedCandidate[],
  isBusy: (assetId: string) => boolean,
  types: readonly string[],
): SelectAllDisabledReason | null {
  if (selectableUngeneratedIds(assets, isBusy, types).length > 0) return null;
  const anyUngenerated = assets.some(
    (asset) => types.includes(asset.type) && isUngeneratedAsset(asset),
  );
  return anyUngenerated ? "all_busy" : "none_ungenerated";
}
