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
