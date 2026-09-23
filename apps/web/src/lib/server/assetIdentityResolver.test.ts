import { describe, expect, it } from "vitest";
import { normalizeAssetIdentity, resolveAssetIdentity } from "./assetIdentityResolver";

function candidate(
  id: string,
  type: "character" | "scene" | "prop",
  name: string,
  aliases: string[] = [],
) {
  return {
    id,
    type,
    name,
    structured: {
      visualSpec: {
        version: 1,
        kind: type,
        canonicalName: name,
        aliases,
      },
    },
  };
}

describe("asset identity resolver", () => {
  it("normalizes NFKC width, punctuation, whitespace and case across languages", () => {
    expect(normalizeAssetIdentity(" Ｌｉｎ－ＹＡＮ ")).toBe("linyan");
    expect(normalizeAssetIdentity("林　砚！")).toBe("林砚");
    expect(normalizeAssetIdentity("旧・駅（夜）")).toBe("旧駅夜");
  });

  it("distinguishes canonical exact matches from alias matches", () => {
    const candidates = [candidate("char-lin", "character", "林砚", ["阿砚", "Lin Yan"])];
    expect(resolveAssetIdentity({ type: "character", name: "林-砚", candidates })).toMatchObject({
      decision: "exact",
      assetId: "char-lin",
    });
    expect(resolveAssetIdentity({ type: "character", name: "LIN YAN", candidates })).toMatchObject({
      decision: "alias",
      assetId: "char-lin",
    });
  });

  it("isolates identical names by asset type", () => {
    const candidates = [
      candidate("scene-key", "scene", "钥匙"),
      candidate("prop-key", "prop", "钥匙"),
    ];
    expect(resolveAssetIdentity({ type: "prop", name: "钥匙", candidates })).toMatchObject({
      decision: "exact",
      assetId: "prop-key",
    });
  });

  it("returns every candidate and no winner when aliases collide", () => {
    const candidates = [
      candidate("char-a", "character", "林砚", ["队长"]),
      candidate("char-b", "character", "乔安", ["队长"]),
    ];
    const result = resolveAssetIdentity({ type: "character", name: "队长", candidates });
    expect(result).toEqual({
      decision: "ambiguous",
      normalizedQuery: "队长",
      candidates: [
        {
          assetId: "char-a",
          canonicalName: "林砚",
          matchedBy: [{ kind: "alias", value: "队长" }],
        },
        {
          assetId: "char-b",
          canonicalName: "乔安",
          matchedBy: [{ kind: "alias", value: "队长" }],
        },
      ],
    });
    expect(result).not.toHaveProperty("assetId");
  });

  it("does not fuzzy-merge a near name and remains deterministic on rerun", () => {
    const input = {
      type: "character" as const,
      name: "林彦",
      candidates: [candidate("char-lin", "character", "林砚", ["阿砚"])],
    };
    expect(resolveAssetIdentity(input)).toEqual({ decision: "create", normalizedQuery: "林彦" });
    expect(resolveAssetIdentity(input)).toEqual(resolveAssetIdentity(input));
  });

  it("falls back to the legacy asset name when visualSpec is unavailable", () => {
    expect(
      resolveAssetIdentity({
        type: "scene",
        name: "旧站台",
        candidates: [{ id: "legacy", type: "scene", name: "旧站台", structured: { keep: true } }],
      }),
    ).toMatchObject({ decision: "exact", assetId: "legacy" });
  });
});
