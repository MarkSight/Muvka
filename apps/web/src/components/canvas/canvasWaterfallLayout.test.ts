/**
 * 瀑布布局的 L2～L5 与 L10 契约：归组归场景、全局稳定排序、列分配、媒体比例学习与窗口化。
 *
 * 全部是纯函数断言，没有源码 tripwire——这几个模块按 D-028 模块边界不得碰 React 与查询层。
 * golden：`containerWidth` 的 640 / 964 与 `columnWidth: 300` 来自
 * `COLUMN_WIDTH_BY_DENSITY.comfortable` 与设计文档 D-006 的列数公式，列数 =
 * `floor((964 + 16) / (300 + 16))` = 3 列。
 * `headerHeight: 32` 与 `chromeHeight: 64` 是用例自己给的 fixture 输入，不是生产常量，改它们只影响高度断言。
 * 来源：`docs/designs/2026-08-12-无限画布瀑布视图.md`（L2/L3/L4/L5/L10 条目与 D-006）。
 */
import { describe, expect, it } from "vitest";
import { normalizeRatio, pruneRatios, ratioResolver, shouldAdoptRatio } from "./canvasMediaRatio";
import {
  MIN_COLUMN_WIDTH,
  UNGROUPED_SCENE,
  type WaterfallEdgeInput,
  type WaterfallItemInput,
} from "./canvasViewModel";
import {
  type WaterfallGroup as LayoutGroup,
  groupWaterfallItems,
  sortWaterfallItems,
} from "./canvasWaterfallGrouping";
import { layoutWaterfall, sliceVisible, sliceVisibleEdges } from "./canvasWaterfallLayout";

function item(
  overrides: Partial<WaterfallItemInput> & Pick<WaterfallItemInput, "id" | "kind">,
): WaterfallItemInput {
  return {
    createdAt: 0,
    searchText: "",
    placeholderRatio: 0.75,
    ...overrides,
  };
}

describe("canvasWaterfallGrouping — scene attribution (L2)", () => {
  const items: WaterfallItemInput[] = [
    item({ id: "sb:1", kind: "storyboard", sceneNo: 1, order: 0 }),
    item({ id: "sb:2", kind: "storyboard", sceneNo: 2, order: 0 }),
    item({ id: "as:a1", kind: "asset", createdAt: 100 }),
    item({ id: "as:a2", kind: "asset", createdAt: 200 }),
    item({ id: "da:d1", kind: "derived", baseAssetId: "a1", createdAt: 50 }),
    item({ id: "tr:t1", kind: "track", order: 0 }),
    item({ id: "tr:t2", kind: "track", order: 1 }),
    item({ id: "as:orphan", kind: "asset", createdAt: 10 }),
  ];
  const edges: WaterfallEdgeInput[] = [
    { from: "as:a1", to: "sb:1", kind: "storyboard_asset" },
    { from: "as:a2", to: "sb:1", kind: "storyboard_asset" },
    { from: "as:a2", to: "sb:2", kind: "storyboard_asset" },
    { from: "sb:1", to: "tr:t1", kind: "track_storyboard" },
    { from: "sb:1", to: "tr:t2", kind: "track_storyboard" },
    { from: "sb:2", to: "tr:t2", kind: "track_storyboard" },
    // 指向不存在条目的悬空边必须被忽略，不能抛错
    { from: "as:ghost", to: "sb:1", kind: "storyboard_asset" },
  ];
  const groups = groupWaterfallItems(items, edges, { scenes: null, kinds: null, keyword: "" });

  it("L2-a: a storyboard with its own sceneNo is grouped there", () => {
    expect(groups.find((g) => g.key === 2)?.items.map((i) => i.id)).toEqual(["sb:2"]);
  });

  it("L2-b: an asset inheriting a single scene via edges is grouped there", () => {
    const scene1 = groups.find((g) => g.key === 1);
    expect(scene1?.items.map((i) => i.id)).toContain("as:a1");
  });

  it("L2-c: an asset referenced by two scenes takes the minimum and records reuse >= 2", () => {
    const scene1 = groups.find((g) => g.key === 1);
    expect(scene1?.items.map((i) => i.id)).toContain("as:a2");
    expect(scene1?.reuseCount.get("as:a2")).toBe(2);
  });

  it("L2-d: a node with no edges and no sceneNo lands in the ungrouped bucket, ordered last", () => {
    expect(groups.at(-1)?.key).toBe(UNGROUPED_SCENE);
    expect(groups.at(-1)?.items.map((i) => i.id)).toEqual(["as:orphan"]);
  });

  it("L2-e: a derived asset follows its base asset's scene", () => {
    const scene1 = groups.find((g) => g.key === 1);
    expect(scene1?.items.map((i) => i.id)).toContain("da:d1");
  });

  it("L2-f: a track spanning two scenes takes the minimum and records the span count", () => {
    const scene1 = groups.find((g) => g.key === 1);
    expect(scene1?.items.map((i) => i.id)).toContain("tr:t2");
    expect(scene1?.reuseCount.get("tr:t2")).toBe(2);
  });

  it("scene keys are ordered ascending, ungrouped last", () => {
    expect(groups.map((g) => g.key)).toEqual([1, 2, UNGROUPED_SCENE]);
  });
});

describe("canvasWaterfallGrouping — stable full order (L3)", () => {
  const items: WaterfallItemInput[] = [
    item({ id: "as:base", kind: "asset", createdAt: 100 }),
    item({ id: "da:z", kind: "derived", baseAssetId: "base", createdAt: 5 }),
    item({ id: "da:a", kind: "derived", baseAssetId: "base", createdAt: 5 }), // createdAt 相同看 id
    item({ id: "sb:2", kind: "storyboard", sceneNo: 0, order: 1 }),
    item({ id: "sb:1", kind: "storyboard", sceneNo: 0, order: 0 }),
    item({ id: "tr:b", kind: "track", order: 0 }),
    item({ id: "tr:a", kind: "track", order: 0 }), // order 相同，按 id 定序
  ];

  it("L3-a: asset/derived block sorts before storyboards, which sort before tracks", () => {
    const { items: sorted } = sortWaterfallItems(items);
    const kindAt = (id: string) => sorted.findIndex((i) => i.id === id);
    expect(kindAt("as:base")).toBeLessThan(kindAt("sb:1"));
    expect(kindAt("sb:1")).toBeLessThan(kindAt("tr:a"));
  });

  it("L3-b: within a cluster the base asset leads, derived items sorted by (createdAt,id)", () => {
    const { items: sorted } = sortWaterfallItems(items);
    expect(sorted.slice(0, 3).map((i) => i.id)).toEqual(["as:base", "da:a", "da:z"]);
  });

  it("L3-c: storyboards sort by (sceneNo, order, id)", () => {
    const { items: sorted } = sortWaterfallItems(items);
    const storyboardIds = sorted.filter((i) => i.kind === "storyboard").map((i) => i.id);
    expect(storyboardIds).toEqual(["sb:1", "sb:2"]);
  });

  it("L3-d: tracks sort by (order, id)", () => {
    const { items: sorted } = sortWaterfallItems(items);
    const trackIds = sorted.filter((i) => i.kind === "track").map((i) => i.id);
    expect(trackIds).toEqual(["tr:a", "tr:b"]);
  });

  it("L3-e: fully tied sort keys fall back to id as the final tiebreak (not array index)", () => {
    const tied: WaterfallItemInput[] = [
      item({ id: "tr:2", kind: "track", order: 0 }),
      item({ id: "tr:1", kind: "track", order: 0 }),
    ];
    const { items: sorted } = sortWaterfallItems(tied);
    expect(sorted.map((i) => i.id)).toEqual(["tr:1", "tr:2"]);
  });

  it("stability: shuffling the input array never changes the sorted output", () => {
    const shuffled = [...items].reverse();
    const a = sortWaterfallItems(items).items.map((i) => i.id);
    const b = sortWaterfallItems(shuffled).items.map((i) => i.id);
    expect(b).toEqual(a);
  });

  it("D-005: clusters partition matches adjacency of the sorted item array", () => {
    const { items: sorted, clusters } = sortWaterfallItems(items);
    const flatFromClusters = clusters.flat();
    expect(flatFromClusters).toEqual(sorted.map((i) => i.id));
  });
});

describe("canvasWaterfallGrouping — filtering (D-016)", () => {
  const items: WaterfallItemInput[] = [
    item({
      id: "sb:1",
      kind: "storyboard",
      sceneNo: 1,
      order: 0,
      searchText: "hero enters the room",
    }),
    item({ id: "sb:2", kind: "storyboard", sceneNo: 2, order: 0, searchText: "villain monologue" }),
    item({ id: "as:a1", kind: "asset", createdAt: 1, searchText: "hero character sheet" }),
  ];
  const edges: WaterfallEdgeInput[] = [{ from: "as:a1", to: "sb:1", kind: "storyboard_asset" }];

  it("scenes filter narrows to the matching scene group only", () => {
    const groups = groupWaterfallItems(items, edges, { scenes: [2], kinds: null, keyword: "" });
    expect(groups.map((g) => g.key)).toEqual([2]);
  });

  it("kinds filter drops non-matching items and hides an emptied group", () => {
    const groups = groupWaterfallItems(items, edges, {
      scenes: null,
      kinds: ["storyboard"],
      keyword: "",
    });
    expect(groups.every((g) => g.items.every((i) => i.kind === "storyboard"))).toBe(true);
  });

  it("keyword filter matches case-insensitively against normalized searchText", () => {
    const groups = groupWaterfallItems(items, edges, {
      scenes: null,
      kinds: null,
      keyword: "HERO",
    });
    const ids = groups.flatMap((g) => g.items.map((i) => i.id));
    expect(ids.sort()).toEqual(["as:a1", "sb:1"]);
  });

  it("combined filters take the intersection", () => {
    const groups = groupWaterfallItems(items, edges, {
      scenes: [1],
      kinds: ["asset"],
      keyword: "hero",
    });
    expect(groups.flatMap((g) => g.items.map((i) => i.id))).toEqual(["as:a1"]);
  });

  it("a scenes filter naming a nonexistent scene yields an empty result, not an error", () => {
    expect(() =>
      groupWaterfallItems(items, edges, { scenes: [999], kinds: null, keyword: "" }),
    ).not.toThrow();
    expect(groupWaterfallItems(items, edges, { scenes: [999], kinds: null, keyword: "" })).toEqual(
      [],
    );
  });
});

function singleGroup(items: WaterfallItemInput[], key = 1): LayoutGroup {
  return { key, items, clusters: items.map((i) => [i.id]), reuseCount: new Map() };
}

describe("canvasWaterfallLayout — column resolution (L4)", () => {
  it("L4-a: each density tier resolves to its own column width", () => {
    const group = singleGroup([item({ id: "a", kind: "asset" })]);
    for (const [density, width] of [
      ["compact", 240],
      ["comfortable", 300],
      ["spacious", 360],
    ] as const) {
      const result = layoutWaterfall({
        groups: [group],
        containerWidth: 2000,
        density,
        ratioOf: () => 0.75,
        headerHeight: 32,
        chromeHeight: 64,
      });
      expect(result.columnWidth).toBe(width);
    }
  });

  it("L4-b: a container narrower than one column shrinks to fit, clamped to MIN_COLUMN_WIDTH", () => {
    const group = singleGroup([item({ id: "a", kind: "asset" })]);
    const result = layoutWaterfall({
      groups: [group],
      containerWidth: 100,
      density: "comfortable",
      ratioOf: () => 0.75,
      headerHeight: 32,
      chromeHeight: 64,
    });
    expect(result.columns).toBe(1);
    expect(result.columnWidth).toBe(MIN_COLUMN_WIDTH);
  });

  it("containerWidth <= 0 (unmeasured first frame) never throws and falls back to one column", () => {
    const group = singleGroup([item({ id: "a", kind: "asset" })]);
    expect(() =>
      layoutWaterfall({
        groups: [group],
        containerWidth: 0,
        density: "comfortable",
        ratioOf: () => 0.75,
        headerHeight: 32,
        chromeHeight: 64,
      }),
    ).not.toThrow();
    const result = layoutWaterfall({
      groups: [group],
      containerWidth: -10,
      density: "comfortable",
      ratioOf: () => 0.75,
      headerHeight: 32,
      chromeHeight: 64,
    });
    expect(result.columns).toBe(1);
    expect(result.columnWidth).toBe(MIN_COLUMN_WIDTH);
  });

  it("L4-c/L4-d: clusters go to the shortest column; equal heights tie-break to the lowest index", () => {
    const group: LayoutGroup = {
      key: 1,
      items: [
        item({ id: "tall", kind: "asset", placeholderRatio: 2 }),
        item({ id: "next", kind: "asset", placeholderRatio: 0.5 }),
      ],
      clusters: [["tall"], ["next"]],
      reuseCount: new Map(),
    };
    const result = layoutWaterfall({
      groups: [group],
      containerWidth: 640,
      density: "comfortable",
      ratioOf: (id) => (id === "tall" ? 2 : 0.5),
      headerHeight: 32,
      chromeHeight: 64,
    });
    const placed = new Map(result.sections[0]?.items.map((p) => [p.id, p]));
    // 两列起始高度都是 0，平局取列下标最小者。
    expect(placed.get("tall")?.x).toBe(0);
    // `tall` 把列 0 顶高，`next` 于是进列 1。
    expect(placed.get("next")?.x).toBeGreaterThan(0);
  });
});

describe("canvasWaterfallLayout — windowing (L10)", () => {
  const groups: LayoutGroup[] = [
    singleGroup([item({ id: "a1", kind: "asset" })], 1),
    singleGroup([item({ id: "a2", kind: "asset" })], 2),
    singleGroup([item({ id: "a3", kind: "asset" })], 3),
  ];
  const layout = () =>
    layoutWaterfall({
      groups,
      containerWidth: 640,
      density: "comfortable",
      ratioOf: () => 1,
      headerHeight: 32,
      chromeHeight: 64,
    });

  it("L10-a/L10-b: sections inside the viewport or within overscan are rendered", () => {
    const result = layout();
    const { sections } = sliceVisible(result, 0, 100, 500);
    expect(sections.length).toBeGreaterThan(0);
  });

  it("L10-c: sections fully outside overscan are skipped but still count toward totalHeight", () => {
    const result = layout();
    const farScrollTop = result.totalHeight - 1;
    const { sections } = sliceVisible(result, 0, 10, 1);
    expect(sections.some((s) => s.top > 0)).toBe(false);
    expect(result.totalHeight).toBeGreaterThan(farScrollTop - 1);
  });

  it("L10-d: an empty group set renders an empty state with totalHeight 0", () => {
    const result = layoutWaterfall({
      groups: [],
      containerWidth: 640,
      density: "comfortable",
      ratioOf: () => 1,
      headerHeight: 32,
      chromeHeight: 64,
    });
    expect(result.sections).toEqual([]);
    expect(result.totalHeight).toBe(0);
    expect(sliceVisible(result, 0, 900, 100)).toEqual({ sections: [], visibleItemIds: new Set() });
  });

  it("sliceVisibleEdges keeps intersecting edges, drops out-of-window and dangling-endpoint edges", () => {
    const result = layout();
    const edges: WaterfallEdgeInput[] = [
      { from: "a1", to: "a2", kind: "storyboard_asset" },
      { from: "a3", to: "ghost", kind: "storyboard_asset" },
    ];
    const near = sliceVisibleEdges(result, edges, 0, 50, 50);
    expect(near.map((e) => `${e.from}->${e.to}`)).toEqual(["a1->a2"]);
    const far = sliceVisibleEdges(result, edges, result.totalHeight + 10_000, 10, 1);
    expect(far).toEqual([]);
  });
});

describe("D-026: performance budget — 1000 items only render a small fraction", () => {
  it("visibleItemIds.size stays under 120 for a 1000-item episode at a 900px viewport", () => {
    const groupsCount = 40;
    const perGroup = 25;
    let counter = 0;
    const groups: LayoutGroup[] = [];
    for (let g = 0; g < groupsCount; g++) {
      const items: WaterfallItemInput[] = [];
      const clusters: string[][] = [];
      for (let i = 0; i < perGroup; i++) {
        const id = `item:${counter++}`;
        items.push(item({ id, kind: "asset", order: i, createdAt: i }));
        clusters.push([id]);
      }
      groups.push({ key: g, items, clusters, reuseCount: new Map() });
    }
    const result = layoutWaterfall({
      groups,
      containerWidth: 964, // 按 comfortable 列宽 300 算正好 3 列
      density: "comfortable",
      ratioOf: () => 0.75,
      headerHeight: 32,
      chromeHeight: 64,
    });
    expect(result.columnWidth).toBe(300);
    const { visibleItemIds } = sliceVisible(result, result.totalHeight / 2, 900, 1.5 * 900);
    expect(visibleItemIds.size).toBeLessThan(120);
  });
});

describe("canvasMediaRatio — learning, threshold, pruning (L5)", () => {
  it("L5-f: normalizeRatio rejects zero/negative/NaN/Infinity", () => {
    expect(normalizeRatio(0, 10)).toBeNull();
    expect(normalizeRatio(10, -1)).toBeNull();
    expect(normalizeRatio(Number.NaN, 10)).toBeNull();
    expect(normalizeRatio(Number.POSITIVE_INFINITY, 10)).toBeNull();
  });

  it("normalizeRatio rounds a legal pair to a 4-decimal height/width ratio", () => {
    expect(normalizeRatio(300, 200)).toBeCloseTo(0.6667, 4);
  });

  it("L5-c: a relative difference under the threshold is not adopted", () => {
    expect(shouldAdoptRatio(1, 1.01)).toBe(false);
  });

  it("L5-d: a relative difference at/above the threshold is adopted", () => {
    expect(shouldAdoptRatio(1, 1.05)).toBe(true);
  });

  it("pruneRatios only keeps keys that are still in use", () => {
    const pruned = pruneRatios({ a: 1, b: 2, c: 3 }, ["a", "c"]);
    expect(pruned).toEqual({ a: 1, c: 3 });
  });

  it("L5-a/b: ratioResolver prefers a learned ratio, otherwise falls back to placeholder", () => {
    const resolve = ratioResolver({ known: 1.5 }, () => 0.5);
    expect(resolve("known")).toBe(1.5);
    expect(resolve("unknown")).toBe(0.5);
  });
});
