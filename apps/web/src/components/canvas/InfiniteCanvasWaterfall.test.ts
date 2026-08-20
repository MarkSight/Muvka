import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { compatibleCreateKinds, connectionPayload } from "./canvasGraph";
import { relationHighlight } from "./canvasRelationHighlight";
import type { WaterfallEdgeInput, WaterfallItemInput } from "./canvasViewModel";
import { projectWaterfallItems } from "./canvasViewModel";
import { mergeLayoutBlob, parseViewPrefs } from "./canvasViewPreferences";
import { groupWaterfallItems } from "./canvasWaterfallGrouping";
import { layoutWaterfall, sliceVisibleEdges } from "./canvasWaterfallLayout";

/*
 * E05 assembly aggregation: view-switch behavior + the ten B1–B10 regression
 * invariants (D-020). This repo has no @testing-library/react or jsdom
 * environment (see the other component test files for the same convention),
 * so InfiniteCanvas.tsx itself cannot be mounted here. Instead:
 *  - view-mode / grouping / highlight / windowing behavior is verified by
 *    driving the exact pure modules InfiniteCanvas.tsx calls, using a
 *    fixture shaped like the charter's acceptance walkthrough (2 scenes, a
 *    base+derived asset pair, an asset reused across scenes, an unassigned
 *    asset, several storyboards/tracks).
 *  - interactions with no pure-function equivalent (marquee, keyboard
 *    delete, lightbox double-click, batch buttons, Agent bar, promoMode
 *    columns, the existing positions/viewport saver) are verified as source
 *    tripwires against InfiniteCanvas.tsx, explicitly labeled as such.
 */

const infiniteCanvasSource = readFileSync(
  fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
  "utf-8",
);

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf-8");
}

function fixture(): { items: WaterfallItemInput[]; edges: WaterfallEdgeInput[] } {
  const nodes = [
    { id: "sb:1a", kind: "storyboard" as const, sceneNo: 1, order: 0, createdAt: 0 },
    { id: "sb:1b", kind: "storyboard" as const, sceneNo: 1, order: 1, createdAt: 0 },
    { id: "sb:2a", kind: "storyboard" as const, sceneNo: 2, order: 0, createdAt: 0 },
    { id: "as:hero", kind: "asset" as const, createdAt: 100, name: "Hero" },
    {
      id: "da:hero-hurt",
      kind: "derived" as const,
      baseAssetId: "hero",
      createdAt: 150,
      name: "Hero (hurt)",
    },
    { id: "as:prop", kind: "asset" as const, createdAt: 50, name: "Prop" }, // referenced in both scenes
    { id: "as:orphan", kind: "asset" as const, createdAt: 10, name: "Unused concept art" },
    { id: "tr:1", kind: "track" as const, order: 0, createdAt: 0 },
  ];
  const items = projectWaterfallItems(nodes, "9:16");
  const edges: WaterfallEdgeInput[] = [
    { from: "as:hero", to: "sb:1a", kind: "storyboard_asset" },
    { from: "as:prop", to: "sb:1a", kind: "storyboard_asset" },
    { from: "as:prop", to: "sb:2a", kind: "storyboard_asset" },
    { from: "sb:1a", to: "tr:1", kind: "track_storyboard" },
  ];
  return { items, edges };
}

describe("view-mode resolution (D-001/D-002)", () => {
  it("a real legacy blob (positions/viewport only) defaults to waterfall — same behavior InfiniteCanvas's seeded effect relies on", () => {
    const legacyBlob = {
      positions: { "sb:1": { x: 10, y: 20 } },
      viewport: { x: 0, y: 0, scale: 1 },
    };
    expect(parseViewPrefs(legacyBlob).mode).toBe("waterfall");
  });

  it("a blob recording mode='graph' stays on graph after reload", () => {
    expect(parseViewPrefs({ view: { mode: "graph" } }).mode).toBe("graph");
  });

  it("an unknown mode string falls back to waterfall, not an error", () => {
    expect(parseViewPrefs({ view: { mode: "spreadsheet" } }).mode).toBe("waterfall");
  });

  it("switching modes writes through mergeLayoutBlob and preserves old positions/viewport/unknown fields (B8/B9)", () => {
    const base = {
      positions: { "sb:1": { x: 1, y: 2 } },
      viewport: { x: 5, y: 6, scale: 1.2 },
      __future: "kept",
    };
    const written = mergeLayoutBlob(base, {
      view: { mode: "graph", density: "comfortable", inspectorWidth: 320 },
    });
    expect(written.positions).toEqual(base.positions);
    expect(written.viewport).toEqual(base.viewport);
    expect(written.__future).toBe("kept");
    expect(parseViewPrefs(written).mode).toBe("graph");
  });
});

describe("waterfall grouping/order for the acceptance-walkthrough fixture (B10, D-003~D-005)", () => {
  const { items, edges } = fixture();
  const groups = groupWaterfallItems(items, edges, { scenes: null, kinds: null, keyword: "" });

  it("scene 1 orders asset/derived cluster before storyboards before tracks (production order)", () => {
    const scene1 = groups.find((g) => g.key === 1);
    const ids = scene1?.items.map((i) => i.id) ?? [];
    expect(ids.indexOf("as:hero")).toBeLessThan(ids.indexOf("sb:1a"));
    expect(ids.indexOf("sb:1a")).toBeLessThan(ids.indexOf("tr:1"));
  });

  it("a base asset's cluster keeps its derived asset immediately adjacent", () => {
    const scene1 = groups.find((g) => g.key === 1);
    const ids = scene1?.items.map((i) => i.id) ?? [];
    const heroIdx = ids.indexOf("as:hero");
    expect(ids[heroIdx + 1]).toBe("da:hero-hurt");
  });

  it("an asset referenced by two scenes is grouped at min(sceneNo) and flagged reused (D-003/D-013 badge threshold)", () => {
    const scene1 = groups.find((g) => g.key === 1);
    expect(scene1?.items.map((i) => i.id)).toContain("as:prop");
    expect(scene1?.reuseCount.get("as:prop")).toBe(2);
  });

  it("an asset with no scene-attributing edges lands in the ungrouped bucket, ordered after every real scene", () => {
    expect(groups.at(-1)?.items.map((i) => i.id)).toEqual(["as:orphan"]);
  });

  it("real business edges only ever point asset/derived → storyboard → track (B10 direction invariant)", () => {
    for (const edge of edges) {
      const from = items.find((i) => i.id === edge.from);
      const to = items.find((i) => i.id === edge.to);
      const rank = (kind: string) =>
        kind === "asset" || kind === "derived" ? 0 : kind === "storyboard" ? 1 : 2;
      expect(rank(from?.kind ?? "")).toBeLessThan(rank(to?.kind ?? ""));
    }
  });
});

describe("relation highlight — no-focus dimming and hover/selection highlight (D-012)", () => {
  const { edges } = fixture();

  it("with no hover and no selection, every edge and node is unhighlighted (both views default-dim)", () => {
    const result = relationHighlight(edges, []);
    expect(result.nodes.size).toBe(0);
    expect(result.edges.size).toBe(0);
  });

  it("hovering a storyboard highlights its upstream assets and downstream track", () => {
    const result = relationHighlight(edges, ["sb:1a"]);
    expect(result.upstream.has("as:hero")).toBe(true);
    expect(result.upstream.has("as:prop")).toBe(true);
    expect(result.downstream.has("tr:1")).toBe(true);
  });
});

describe("windowing: overscan-excluded edges are not mounted (D-011)", () => {
  it("an edge whose endpoints are both outside the overscan window is dropped, in-window edges are kept", () => {
    const { items, edges } = fixture();
    const groups = groupWaterfallItems(items, edges, { scenes: null, kinds: null, keyword: "" });
    const layout = layoutWaterfall({
      groups,
      containerWidth: 640,
      density: "comfortable",
      ratioOf: () => 0.75,
      headerHeight: 32,
      chromeHeight: 64,
    });
    const near = sliceVisibleEdges(layout, edges, 0, 50, 20);
    const far = sliceVisibleEdges(layout, edges, layout.totalHeight + 100_000, 10, 1);
    expect(far).toEqual([]);
    expect(near.length).toBeGreaterThan(0);
  });
});

describe("D-019: connect-picker legal targets mirror the graph view's port-drag contract", () => {
  it("an asset may connect to a storyboard but not directly to a track", () => {
    expect(compatibleCreateKinds("asset")).toContain("storyboard");
    expect(
      connectionPayload({ kind: "asset", refId: "a" }, { kind: "track", refId: "t" }),
    ).toBeNull();
    expect(
      connectionPayload({ kind: "asset", refId: "a" }, { kind: "storyboard", refId: "s" }),
    ).not.toBeNull();
  });
});

describe("D-030: new components never call a mutation or the API client directly", () => {
  const componentFiles = [
    "./CanvasCard.tsx",
    "./CanvasToolbar.tsx",
    "./CanvasSceneNav.tsx",
    "./CanvasInspectorPanel.tsx",
    "./CanvasConnectPicker.tsx",
    "./CanvasWaterfallView.tsx",
  ];

  it("no new canvas component imports @tanstack/react-query or `@/lib/api`", () => {
    for (const file of componentFiles) {
      const source = readSource(file);
      const importLines = source
        .split("\n")
        .filter((line) => line.trimStart().startsWith("import "));
      for (const line of importLines) {
        expect(line).not.toMatch(/@tanstack\/react-query/);
        expect(line).not.toMatch(/@\/lib\/api/);
      }
    }
  });

  it("D-030: InfiniteCanvas.tsx is still the sole owner of every action mutation (each appears exactly once)", () => {
    const mutationOwners = [
      "const generate = useMutation",
      "const generateSelected = useMutation",
      "const deleteNodes = useMutation",
      "const link = useMutation",
      "const unlink = useMutation",
      "const editImage = useMutation",
      "const createAsset = useMutation",
      "const createStoryboard = useMutation",
      "const createConnectedNode = useMutation",
      "const addDerived = useMutation",
      "const resyncVariation = useMutation",
      "const promoteVariation = useMutation",
      "const savePrompt = useMutation",
      "const selectMediaCandidate = useMutation",
      "const selectVideoCandidate = useMutation",
      "const generatePrompt = useMutation",
      "const generateAudio = useMutation",
    ];
    for (const owner of mutationOwners) {
      const count = infiniteCanvasSource.split(owner).length - 1;
      expect(count).toBe(1);
    }
  });
});

describe("B1–B10 source tripwires (interactions with no pure-function equivalent in this no-jsdom repo)", () => {
  it("B1: graph pan/drag/arrange/fitView entry points are all still present", () => {
    expect(infiniteCanvasSource).toContain("onPointerDown={startPan}");
    expect(infiniteCanvasSource).toContain("startDrag(event, node.id)");
    expect(infiniteCanvasSource).toContain("arrange(layoutMode)");
    expect(infiniteCanvasSource).toContain("fitView()");
  });

  it("B2: port-drag connection still goes through connectionPayload/invalidConnectReason", () => {
    expect(infiniteCanvasSource).toContain(
      "function tryLink(fromId: string, toId: string): boolean",
    );
    expect(infiniteCanvasSource).toContain("connectionPayload(from, to)");
    expect(infiniteCanvasSource).toContain("invalidConnectReason(");
  });

  it("B3: marquee selection and Delete/Backspace batch removal are both still wired", () => {
    expect(infiniteCanvasSource).toContain("setMarquee(");
    expect(infiniteCanvasSource).toContain('e.key !== "Delete" && e.key !== "Backspace"');
    expect(infiniteCanvasSource).toContain("removeSelected()");
  });

  it("B4: lightbox open and media candidate strip are both still present", () => {
    expect(infiniteCanvasSource).toContain("setLightbox(");
    expect(infiniteCanvasSource).toContain("MediaCandidateStrip");
  });

  it("B5: every generation/derive/resync/promote action mutation is still declared", () => {
    for (const owner of [
      "const generate = useMutation",
      "const generateAudio = useMutation",
      "const addDerived = useMutation",
      "const resyncVariation = useMutation",
      "const promoteVariation = useMutation",
    ]) {
      expect(infiniteCanvasSource).toContain(owner);
    }
  });

  it("B6: the Agent command bar (useChat + askAgent) is still present", () => {
    expect(infiniteCanvasSource).toContain("useChat({");
    expect(infiniteCanvasSource).toContain("const askAgent = async () => {");
  });

  it("B7: promoMode's TrackAspectBadge and the 16:9/9:16 graph-view columns are still present", () => {
    expect(infiniteCanvasSource).toContain("export function TrackAspectBadge(");
    expect(infiniteCanvasSource).toContain('data-testid="canvas-track-columns"');
    expect(infiniteCanvasSource).toContain('data-testid="canvas-track-column-16-9"');
  });

  it("B8: the existing positions/viewport CanvasCheckpointSaver is untouched and separate from the new view-prefs writer", () => {
    expect(infiniteCanvasSource).toContain("saverRef.current = new CanvasCheckpointSaver(");
    expect(infiniteCanvasSource).toContain(
      "json: { layout: { positions: state.positions, viewport: state.viewport } }",
    );
    expect(infiniteCanvasSource).toContain("viewWriterRef.current = createLayoutWriter({");
  });

  it("B9: old layout blobs (positions/viewport only, or {}) parse without throwing and keep defaults — see canvasViewPreferences.test.ts for the full L1/L9 matrix", () => {
    expect(() => parseViewPrefs({})).not.toThrow();
    expect(() =>
      parseViewPrefs({ positions: {}, viewport: { x: 0, y: 0, scale: 1 } }),
    ).not.toThrow();
  });

  it("B10: the graph render block still derives its edge color from the real to-node kind (asset/derived→storyboard→track)", () => {
    expect(infiniteCanvasSource).toContain("edgeKindColor(nodeById.get(e.to)?.kind");
  });
});
