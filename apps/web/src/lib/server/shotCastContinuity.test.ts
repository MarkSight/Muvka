/**
 * 名册服装接连续性（D-312 B-312-continuity）：本镜 `continuityState.characters[].costume.description`
 * 写了当前服装时，名册的 `outfit` 以它为准，覆盖设定板上的默认服装；没写就保持设定板锚点。
 *
 * 规格：
 *   1. 按角色资产 id 对号入座，不按顺序猜；连续性里没有该角色、服装描述为空白都不覆盖。
 *   2. 不改入参，返回新的名册；其余字段（性别、发型）原样保留。
 */
import { describe, expect, it } from "vitest";
import { withContinuityOutfits } from "./shotCastContinuity";

const continuity = (characters: { characterAssetId: string; description: string }[]) => ({
  continuityState: {
    version: 1,
    characters: characters.map((c) => ({
      characterAssetId: c.characterAssetId,
      costume: { assetId: null, description: c.description },
      injury: "",
      heldPropAssetIds: [],
    })),
  },
});

describe("withContinuityOutfits", () => {
  const cast = [
    { gender: "female" as const, hair: "ponytail", outfit: "grey-blue shirt" },
    { gender: "male" as const },
  ];

  it("连续性里的当前服装覆盖设定板默认服装，其余字段保留", () => {
    const next = withContinuityOutfits(
      cast,
      ["ast_lin", "ast_chen"],
      continuity([
        { characterAssetId: "ast_lin", description: "work casual, creased cuffs" },
        { characterAssetId: "ast_chen", description: "dark jacket" },
      ]),
    );

    expect(next).toEqual([
      { gender: "female", hair: "ponytail", outfit: "work casual, creased cuffs" },
      { gender: "male", outfit: "dark jacket" },
    ]);
    expect(cast[0]?.outfit).toBe("grey-blue shirt");
  });

  it("没有该角色的连续性或服装描述为空白时保持原锚点", () => {
    const next = withContinuityOutfits(
      cast,
      ["ast_lin", "ast_chen"],
      continuity([{ characterAssetId: "ast_lin", description: "   " }]),
    );

    expect(next).toEqual(cast);
  });

  it("分镜没有连续性状态时原样返回", () => {
    expect(withContinuityOutfits(cast, ["ast_lin", "ast_chen"], {})).toEqual(cast);
  });
});
