import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("assets media preview consistency", () => {
  const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
  const processingSource = readFileSync(
    fileURLToPath(new URL("../../../../components/AssetCardProcessing.tsx", import.meta.url)),
    "utf8",
  );

  it("shows lightbox images without a project-ratio preview frame", () => {
    const lightbox = source.slice(
      source.indexOf("function AssetLightbox"),
      source.indexOf("/** Compact single-row cross-project importer"),
    );

    expect(lightbox).toContain("resolveMediaSrc(projectId, media.src)");
    expect(lightbox).toContain("preview.name");
    expect(lightbox).toContain("preview.prompt");
    expect(lightbox).toContain("t.assetPromptLabel");
    expect(lightbox).toContain("<img");
    expect(lightbox).toContain('className="max-h-[72vh] max-w-[82vw]');
    expect(lightbox).not.toContain(
      'ratio={ratio}\n            state="succeeded"\n            alt={asset.name}\n            fit="contain"',
    );
  });

  it("keeps the shared MediaPreview for lightbox videos", () => {
    const lightbox = source.slice(
      source.indexOf("function AssetLightbox"),
      source.indexOf("/** Compact single-row cross-project importer"),
    );

    expect(lightbox).toContain("<MediaPreview");
    expect(lightbox).toContain("kind={media.kind}");
    expect(lightbox).toContain("ratio={ratio}");
    expect(lightbox).toContain('fit="contain"');
  });

  it("passes the preview item into the asset lightbox", () => {
    const call = source.slice(source.indexOf("<AssetLightbox"), source.indexOf("{createOpen && ("));

    expect(call).toContain("<AssetLightbox");
    expect(call).toContain("preview={preview}");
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

    expect(card).toContain("onClick={media.src ? () => onOpenPreview() : undefined}");
    expect(source).toContain("assetLightboxPreview(asset, ratio)");
    expect(card).not.toContain("onClick={media.src ? onOpenPreview : undefined}");
    expect(card).not.toContain('onClick={media.kind === "image"');
  });

  it("includes derived asset prompts in the shared lightbox text", () => {
    const modelSource = readFileSync(
      fileURLToPath(new URL("../../../../components/assetDerivedRowsModel.ts", import.meta.url)),
      "utf8",
    );
    expect(source).toContain("prompt: string;");
    expect(modelSource).toContain("[derived.usageScenario, derived.prompt].filter(Boolean).join");
  });

  it("keeps asset card media in a fixed-width left preview rail", () => {
    const card = source.slice(
      source.indexOf("function AssetCard"),
      source.indexOf("function StateChip"),
    );

    expect(card).toContain("assetPreviewFrameStyle()");
    expect(card).toContain('className="asset-preview-rail');
    expect(card).toContain("min-h-16 max-w-[42%]");
    expect(card).toContain("items-stretch");
    expect(card).toContain('className="h-full min-h-16 w-full"');
    expect(card.indexOf('className="asset-preview-rail')).toBeLessThan(
      card.indexOf('<div className="min-w-0 flex-1 space-y-2">'),
    );
    expect(card).not.toContain('className="w-20 shrink-0"');
  });

  it("regression: asset cards blur intro and prompt text with a two-line prompt clamp（2026-06-21）", () => {
    const card = source.slice(
      source.indexOf("function AssetCard"),
      source.indexOf("function StateChip"),
    );

    expect(card).toContain("<AssetCardProcessing");
    expect(processingSource).toContain("t.assetDescriptionLabel");
    expect(processingSource).toContain("t.assetPromptLabel");
    expect(processingSource).toContain("line-clamp-4");
    expect(processingSource).not.toContain("line-clamp-2");
  });

  it("uses the shared asset-card processing owner", () => {
    const card = source.slice(
      source.indexOf("function AssetCard"),
      source.indexOf("function StateChip"),
    );

    expect(card).toContain("<AssetCardProcessing");
    expect(card).not.toContain("saveAndRegenerate");
    expect(card).not.toContain("assets/generate");
  });

  it("regression: derived asset thumbnails use the shared 16:9 asset frame（2026-06-23）", () => {
    const card = source.slice(
      source.indexOf("function AssetCard"),
      source.indexOf("function StateChip"),
    );
    const sharedSource = readFileSync(
      fileURLToPath(new URL("../../../../components/AssetDerivedRows.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain('from "@/components/AssetDerivedRows"');
    expect(card).toContain("<AssetDerivedRows");
    expect(sharedSource).toContain('className="asset-derived-card');
    expect(sharedSource).toContain('className="asset-derived-preview-frame');
    expect(sharedSource).toContain("assetPreviewFrameStyle()");
    expect(sharedSource).toContain('className="w-full rounded-none border-0"');
    expect(sharedSource).not.toContain('assetPreviewFrameStyle("8rem")');
    expect(card).not.toContain("derived.map((d)");
    expect(card).not.toContain('className="w-10 shrink-0"');
  });

  it("uses one rail width contract across visual asset types", () => {
    const helper = source.slice(
      source.indexOf("function assetPreviewFrameStyle"),
      source.indexOf("function assetLightboxPreview"),
    );

    expect(helper).toContain('width = "13.333rem"');
    expect(helper).not.toContain("ratio.split");
    expect(helper).not.toContain("--asset-preview-base-height");
  });

  it("regression: visual asset previews no longer branch to character or prop ratios（2026-06-23）", () => {
    const helper = source.slice(
      source.indexOf("function assetPreviewRatio"),
      source.indexOf("function assetPreviewFrameStyle"),
    );

    expect(helper).toContain("assetSheetAspectForType(asset.type)");
    expect(helper).not.toContain('"4:1"');
    expect(helper).not.toContain('"1:1"');
  });

  it("wires base and derived candidates into the same lightbox preview path", () => {
    const card = source.slice(
      source.indexOf("function AssetCard"),
      source.indexOf("function StateChip"),
    );

    expect(card).toContain('candidateLightboxPreview(candidate, asset.name, "image", ratio)');
    expect(card).toContain("<AssetDerivedRows");
    expect(card).not.toContain('candidateLightboxPreview(candidate, d.name, "image", ratio)');
  });

  it("applies the same AssetCard preview contract to every asset tab", () => {
    expect(source).toContain('const TYPES = ["character", "scene", "prop", "clip", "audio"]');
    expect(source).toContain("filtered.map((asset) => (");
    expect(source).toContain("<AssetCard");
  });

  it("routes batch generation and selection through shared client owners", () => {
    expect(source).toContain('from "@/lib/client/taskSubmission"');
    expect(source).toContain('from "@/lib/client/selection"');
    expect(source).toContain("invalidateTaskSubmissionQueries(queryClient, projectId");
    expect(source).toContain("readyIds(");
    expect(source).toContain("addManySelection(");
  });

  it("surfaces candidate selection and task submission failures", () => {
    expect(source).toContain("operationMessage");
    expect(source).toContain("taskSubmissionErrorMessage(error, t.operationFailed)");
    expect(source).toContain("summary.failures.map(failureMessage)");
  });
});
