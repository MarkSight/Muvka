import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("assets media preview consistency", () => {
  const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");

  it("uses the shared MediaPreview inside the asset lightbox", () => {
    const lightbox = source.slice(
      source.indexOf("function AssetLightbox"),
      source.indexOf("/** Compact single-row cross-project importer"),
    );

    expect(lightbox).toContain("<MediaPreview");
    expect(lightbox).toContain("kind={media.kind}");
    expect(lightbox).toContain("ratio={ratio}");
    expect(lightbox).toContain('fit="contain"');
    expect(lightbox).not.toContain("<img");
  });

  it("passes the project ratio into the asset lightbox", () => {
    const call = source.slice(source.indexOf("{preview && ("), source.indexOf("{createOpen && ("));

    expect(call).toContain("<AssetLightbox");
    expect(call).toContain("ratio={ratio}");
  });

  it("imports shared browser-safe helpers through concrete subpaths", () => {
    expect(source).not.toContain('from "@markartland/shared"');
    expect(source).toContain('from "@markartland/shared/projectOptions"');
  });

  it("lets generated asset images and videos open the shared lightbox", () => {
    const card = source.slice(
      source.indexOf("function AssetCard"),
      source.indexOf("function StateChip"),
    );

    expect(card).toContain("onClick={media.src ? onOpenPreview : undefined}");
    expect(card).not.toContain('onClick={media.kind === "image"');
  });
});
