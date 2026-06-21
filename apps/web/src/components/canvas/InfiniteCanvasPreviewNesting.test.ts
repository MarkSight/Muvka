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
      source.indexOf("function StoryboardAssetLinks"),
    );

    expect(lightbox).toContain('className="absolute inset-0 h-full w-full bg-black/80"');
    expect(lightbox).toContain('className="relative z-10 max-h-full max-w-2xl"');
    expect(lightbox).not.toContain(
      '<button\n          type="button"\n          className="absolute inset-0 z-40 flex items-center',
    );
  });

  it("regression: inspector renders prompt asset mentions with the shared highlighter（2026-06-21）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./InfiniteCanvas.tsx", import.meta.url)),
      "utf8",
    );
    const inspector = source.slice(source.indexOf("function Inspector"));

    expect(source).toContain("buildCanvasAssetMentionCatalog(");
    expect(source).toContain("assetCatalog: AssetMentionCatalogItem[];");
    expect(inspector).toContain("<AssetMentionText text={prompt} catalog={node.assetCatalog} />");
    expect(inspector).toContain("MentionTextarea");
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
});
