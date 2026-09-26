import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("InfiniteCanvas media previews", () => {
  it("does not wrap media previews in buttons", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).not.toContain('<button type="button" className="block w-full"');
  });

  it("keeps the lightbox close layer separate from interactive media", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const lightbox = source.slice(
      source.indexOf("{/* media lightbox */}"),
      source.indexOf("function groupMediaCandidates"),
    );

    expect(lightbox).toContain(
      'className="absolute inset-0 h-full w-full bg-[var(--mal-overlay-lightbox)]"',
    );
    expect(lightbox).toContain('className="relative z-10 max-h-full max-w-2xl"');
    expect(lightbox).not.toContain(
      '<button\n          type="button"\n          className="absolute inset-0 z-40 flex items-center',
    );
  });

  it("regression: inspector prompt must have one editable surface without a duplicate read-only block（2026-06-22）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const inspector = source.slice(source.indexOf("function Inspector"));

    expect(inspector).toContain("MentionTextarea");
    expect(inspector).not.toContain("<AssetMentionText");
  });

  it("regression: canvas nodes suppress native media dragging（2026-06-21）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const nodes = source.slice(
      source.indexOf("{/* nodes */}"),
      source.indexOf("{/* inspector */}"),
    );

    expect(nodes).toContain("onDragStart={(event) => event.preventDefault()}");
    expect(nodes).toContain("onPointerDown={(event) => startDrag(event, node.id)}");
    expect(nodes).not.toContain("onMouseDown={(e) => startDrag(e, node.id)}");
  });

  it("regression: Inspector 连接列表复用蓝色资产名称组件（2026-06-22）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source.match(/<CanvasAssetConnectionLabel/g)).toHaveLength(1);
    expect(source).not.toContain("formatAssetLinkLabel");
  });

  it("regression: dragging a node does not select it before click-vs-drag is known（2026-06-29）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const startDrag = source.slice(
      source.indexOf("const startDrag ="),
      source.indexOf("const startConnect ="),
    );

    expect(startDrag).toContain("NODE_CLICK_MOVE_THRESHOLD");
    expect(startDrag).toContain("let moved = false");
    expect(startDrag).toContain("const finishClick = () =>");
    expect(startDrag).toContain("if (!moved)");
    expect(startDrag).not.toContain("if (!(selected.has(id) && selected.size > 1))");
  });

  it("regression: storyboard cards do not expose technical link order controls（2026-06-29）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const nodes = source.slice(
      source.indexOf("{/* nodes */}"),
      source.indexOf("{createMenu && nodeById.has(createMenu.sourceId)"),
    );

    expect(source).not.toContain("function StoryboardAssetLinks");
    expect(source).not.toContain("storyboard_asset_order");
    expect(nodes).not.toContain("<ArrowDown");
    expect(nodes).not.toContain("onReorder");
  });

  it("regression: asset and derived canvas previews do not inherit the project video ratio（2026-06-23）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('from "@markartland/shared/projectOptions"');
    expect(source).toContain("function nodePreviewRatio");
    expect(source).toContain('node.kind === "asset"');
    expect(source).toContain('node.kind === "derived"');
    expect(source).toContain("assetSheetAspectForType");
    expect(source).toContain("const previewRatio = nodePreviewRatio(node, ratio)");
    expect(source).toContain("ratio={lightbox.ratio}");
  });

  it("regression: canvas ports and hit boxes use per-node geometry after 16:9 asset resizing（2026-06-29）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("function nodeDimensions");
    expect(source).toContain("const dimensions = nodeDimensions(node, ratio)");
    expect(source).toContain("p.x + dimensions.width >= minX");
    expect(source).toContain("p.y + dimensions.height >= minY");
    expect(source).toContain("p.x + dimensions.width");
    expect(source).toContain("dimensions.height / 2");
    expect(source).not.toContain("const nodeH =");
  });

  it("uses shared confirmation and task submission owners for canvas operations", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('from "@/components/ConfirmDialog"');
    expect(source).toContain('from "@/lib/client/taskSubmission"');
    expect(source).toContain("invalidateTaskSubmissionQueries(queryClient, projectId)");
    expect(source).toContain("t.deleteCanvasNodesBody");
    expect(source).not.toContain("window.confirm");
  });
});
