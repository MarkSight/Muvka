/** One script_episode_assets join row as consumed by the grouping split. */
export interface EpisodeAssetLink {
  id: string;
  assetKind: "asset" | "derived_asset";
  assetId: string;
}

export interface EpisodeAssetGroups {
  used: { assets: string[]; derivedAssets: string[] };
  library: { assets: string[]; derivedAssets: string[] };
}

/** Split the project-library union (explicit mounts ∪ projectDefaultVisible)
 *  into the two UI groups. An id that is both an explicit mount and
 *  default-visible appears only under `used` — explicit mounts win the dedupe.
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
