import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CanvasCard } from "./CanvasCard";
import { CanvasInspectorPanel, clampInspectorWidth } from "./CanvasInspectorPanel";
import { CanvasToolbar } from "./CanvasToolbar";
import { relationHighlight } from "./canvasRelationHighlight";
import type { WaterfallEdgeInput } from "./canvasViewModel";
import { groupWaterfallItems } from "./canvasWaterfallGrouping";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe("relationHighlight — first-order closure (L6)", () => {
  const edges: WaterfallEdgeInput[] = [
    { from: "as:1", to: "sb:1", kind: "storyboard_asset" },
    { from: "sb:1", to: "tr:1", kind: "track_storyboard" },
    { from: "as:2", to: "da:1", kind: "asset_variation" },
  ];

  it("L6-a/L6-e: no focus returns four empty sets", () => {
    const result = relationHighlight(edges, []);
    expect(result.nodes.size).toBe(0);
    expect(result.upstream.size).toBe(0);
    expect(result.downstream.size).toBe(0);
    expect(result.edges.size).toBe(0);
  });

  it("L6-b: a single focused node highlights its direct upstream and downstream", () => {
    const result = relationHighlight(edges, ["sb:1"]);
    expect(result.upstream.has("as:1")).toBe(true);
    expect(result.downstream.has("tr:1")).toBe(true);
    expect(result.nodes.has("sb:1")).toBe(true);
  });

  it("L6-d: multiple focused nodes take the union of their neighborhoods", () => {
    const result = relationHighlight(edges, ["as:1", "as:2"]);
    expect(result.downstream.has("sb:1")).toBe(true);
    expect(result.downstream.has("da:1")).toBe(true);
  });

  it("an isolated node with no edges highlights only itself", () => {
    const result = relationHighlight(edges, ["as:lonely"]);
    expect([...result.nodes]).toEqual(["as:lonely"]);
    expect(result.upstream.size).toBe(0);
    expect(result.downstream.size).toBe(0);
  });

  it("asset_variation structural edges highlight both the base and derived asset regardless of focus side", () => {
    const focusedOnBase = relationHighlight(edges, ["as:2"]);
    expect(focusedOnBase.downstream.has("da:1")).toBe(true);
    const focusedOnDerived = relationHighlight(edges, ["da:1"]);
    expect(focusedOnDerived.upstream.has("as:2")).toBe(true);
  });
});

describe("D-016: keyword filter trims and treats blank as no filter", () => {
  it("a whitespace-only keyword behaves like no keyword filter", () => {
    const items = [
      {
        id: "as:1",
        kind: "asset" as const,
        createdAt: 0,
        searchText: "hero",
        placeholderRatio: 0.75,
      },
    ];
    const withBlank = groupWaterfallItems(items, [], { scenes: null, kinds: null, keyword: "   " });
    const withNone = groupWaterfallItems(items, [], { scenes: null, kinds: null, keyword: "" });
    expect(withBlank.flatMap((g) => g.items.map((i) => i.id))).toEqual(
      withNone.flatMap((g) => g.items.map((i) => i.id)),
    );
  });
});

describe("CanvasToolbar — L8 tidy/fit label mapping", () => {
  function renderToolbar(viewMode: "waterfall" | "graph", graphLayoutMode: "type" | "scene") {
    return renderToStaticMarkup(
      React.createElement(CanvasToolbar, {
        viewMode,
        onViewModeChange: () => {},
        sceneOptions: [],
        selectedScenes: null,
        onScenesChange: () => {},
        kindOptions: [],
        selectedKinds: null,
        onKindsChange: () => {},
        keyword: "",
        onKeywordChange: () => {},
        density: "comfortable",
        onDensityChange: () => {},
        graphLayoutMode,
        onTidyLayout: () => {},
        onFitView: () => {},
      }),
    );
  }

  it("L8-a: waterfall shows the generic tidy-layout label", () => {
    expect(renderToolbar("waterfall", "type")).toContain("Tidy layout");
  });

  it("L8-c: graph + layoutMode=type shows the arrange-by-scene toggle label", () => {
    expect(renderToolbar("graph", "type")).toContain("By scene");
  });

  it("L8-c: graph + layoutMode=scene shows the arrange-by-type toggle label", () => {
    expect(renderToolbar("graph", "scene")).toContain("By type");
  });

  it("L8-b/L8-d: both views show the same fit-to-view label", () => {
    expect(renderToolbar("waterfall", "type")).toContain("Fit to view");
    expect(renderToolbar("graph", "type")).toContain("Fit to view");
  });

  it("the active view button carries aria-pressed=true, the inactive one false", () => {
    const html = renderToolbar("waterfall", "type");
    expect(html).toMatch(/data-testid="canvas-view-waterfall"[^>]*aria-pressed="true"/);
    expect(html).toMatch(/data-testid="canvas-view-graph"[^>]*aria-pressed="false"/);
  });
});

describe("CanvasCard — static structure (D-013/D-023)", () => {
  const baseItem = {
    id: "sb:1",
    kind: "storyboard" as const,
    title: "Storyboard 1-1",
    state: "succeeded",
    media: { kind: "image" as const, src: "storyboards/1.png" },
    previewRatio: "16:9",
  };
  const primary = { busy: false, disabled: false, label: "Generate image" };
  const noop = () => {};

  function renderCard(overrides: Partial<typeof baseItem> = {}) {
    return renderToStaticMarkup(
      React.createElement(CanvasCard, {
        projectId: "proj-1",
        item: { ...baseItem, ...overrides },
        width: 300,
        selected: false,
        highlight: "none",
        primary,
        onSelect: noop,
        onOpenLightbox: noop,
        onPrimaryAction: noop,
        onPreview: noop,
        onGeneratePrompt: noop,
        onConnect: noop,
        onDelete: noop,
      }),
    );
  }

  it("the fixed strip renders the name and the primary action label", () => {
    const html = renderCard();
    expect(html).toContain("Storyboard 1-1");
    expect(html).toContain("Generate image");
  });

  it("secondary actions are hover/selection-only (opacity-0 by default) and absolutely positioned so they never affect layout height", () => {
    const html = renderCard();
    expect(html).toContain('data-testid="canvas-card-secondary-actions"');
    expect(html).toMatch(/canvas-card-secondary-actions"[^>]*class="[^"]*opacity-0/);
    expect(html).toMatch(/canvas-card-secondary-actions"[^>]*class="[^"]*absolute/);
  });

  it("promoMode: the track aspect badge renders with the four-layer depth attribute", () => {
    const html = renderCard({
      kind: "track",
      trackAspect: { aspect: "16:9", source: "project" },
    } as never);
    expect(html).toContain('data-testid="track-aspect-badge"');
    expect(html).toContain('data-aspect-lookup-depth="3"');
  });

  it("the reuse badge only appears once reuseCount reaches 2", () => {
    expect(renderCard({ reuseCount: 1 } as never)).not.toContain("canvas-card-reuse-badge");
    expect(renderCard({ reuseCount: 2 } as never)).toContain("canvas-card-reuse-badge");
  });
});

describe("CanvasInspectorPanel — resizable shell (D-014)", () => {
  it("clampInspectorWidth clamps into [280, 640]", () => {
    expect(clampInspectorWidth(10)).toBe(280);
    expect(clampInspectorWidth(5000)).toBe(640);
    expect(clampInspectorWidth(400)).toBe(400);
  });

  it("the resize handle carries role=separator, vertical orientation, and the current width as aria-valuenow", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        CanvasInspectorPanel,
        { width: 400, onWidthChange: () => {} } as unknown as React.ComponentProps<
          typeof CanvasInspectorPanel
        >,
        React.createElement("div", null, "inspector content"),
      ),
    );
    expect(html).toContain('data-testid="canvas-inspector-resize-handle"');
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-valuenow="400"');
    expect(html).toContain("inspector content");
  });
});
