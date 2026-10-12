/**
 * 名册服装接连续性（D-312）：分镜 `continuityState` 写了某角色本镜的当前服装时，名册 `outfit` 以它为准。
 *
 * 为什么存在：设定板只有一套默认服装，剧情换装（雨衣、职场便装）只记录在分镜的连续性状态里；
 * 英文改写若仍按设定板服装接地，就会把换过的衣服写回去（样片 n=17 / 157 的片内换装）。
 * 纯函数：不读库；入参里的名册与角色 id 必须一一对应（同序）。
 */
import type { RosterMember } from "./shotRoster";

/** 只声明本模块读到的 `continuityState` 形状；`{}`（连续性不可用）与缺省都按没有处理。 */
export interface ShotContinuityOutfitSource {
  continuityState?: {
    characters?: readonly {
      characterAssetId: string;
      costume?: { description?: string };
    }[];
  };
}

/**
 * 返回新名册：第 `i` 位角色（资产 id 为 `assetIds[i]`）在连续性里有非空白服装描述时，`outfit` 换成它；
 * 其余字段与没有连续性服装的角色原样保留。
 */
export function withContinuityOutfits(
  cast: readonly RosterMember[],
  assetIds: readonly string[],
  desc: ShotContinuityOutfitSource,
): RosterMember[] {
  const characters = desc.continuityState?.characters ?? [];
  return cast.map((member, index) => {
    const assetId = assetIds[index];
    const outfit = characters
      .find((character) => character.characterAssetId === assetId)
      ?.costume?.description?.trim();
    return outfit ? { ...member, outfit } : { ...member };
  });
}
