import { describe, expect, it } from "vitest";
import {
  type EpisodeAssetLink,
  selectAllUngeneratedDisabledReason,
  selectableUngeneratedIds,
  splitEpisodeAssetIds,
  ungeneratedCountsByType,
} from "./assetDefaultVisibilityModel";

/**
 * 资产页的两块纯规则：按剧集的「本集已用 / 项目资源库」分组，以及跨类别「选择全部未生成」。
 * 来源：docs/designs/2026-10-05-e2e-20集漫剧测试 D-044（选择全部未生成跨类别、禁用有原因）。
 */

function asset(
  id: string,
  type: string,
  generated: boolean,
): {
  id: string;
  type: string;
  generatedImagePath: string | null;
  filePath: string | null;
} {
  return { id, type, generatedImagePath: generated ? "media/x.png" : null, filePath: null };
}

const types = ["character", "scene", "prop"] as const;

describe("splitEpisodeAssetIds", () => {
  it("explicit episode links win over default visibility", () => {
    const links: EpisodeAssetLink[] = [{ id: "l1", assetKind: "asset", assetId: "a2" }];
    const groups = splitEpisodeAssetIds(links, ["a1", "a2"], []);
    expect(groups.used.assets).toEqual(["a2"]);
    expect(groups.library.assets).toEqual(["a1"]);
  });
});

describe("cross-category ungenerated selection (D-044)", () => {
  const assets = [
    asset("c1", "character", false),
    asset("c2", "character", true),
    asset("s1", "scene", false),
    asset("s2", "scene", false),
    asset("p1", "prop", true),
    asset("g1", "gameplay_clip", false),
  ];

  it("selects ungenerated assets of every visible category, not just one tab", () => {
    expect(selectableUngeneratedIds(assets, () => false, types)).toEqual(["c1", "s1", "s2"]);
  });

  it("counts per category so tabs can show a badge, ignoring hidden categories", () => {
    expect(ungeneratedCountsByType(assets, () => false, types)).toEqual({
      character: 1,
      scene: 2,
      prop: 0,
    });
  });

  it("skips assets whose generation task is already running", () => {
    expect(selectableUngeneratedIds(assets, (id) => id === "s1", types)).toEqual(["c1", "s2"]);
  });

  it("explains why the action is disabled", () => {
    expect(selectAllUngeneratedDisabledReason(assets, () => false, types)).toBeNull();
    expect(
      selectAllUngeneratedDisabledReason([asset("p1", "prop", true)], () => false, types),
    ).toBe("none_ungenerated");
    expect(selectAllUngeneratedDisabledReason(assets, () => true, types)).toBe("all_busy");
  });
});
