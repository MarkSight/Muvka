import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
  "utf8",
);
const processingSource = readFileSync(
  fileURLToPath(new URL("../../../components/AssetCardProcessing.tsx", import.meta.url)),
  "utf8",
);
const derivedRowsSource = readFileSync(
  fileURLToPath(new URL("../../../components/AssetDerivedRows.tsx", import.meta.url)),
  "utf8",
);

function assetsPanelSource(): string {
  return source.slice(
    source.indexOf("function EpisodeAssetsPanel"),
    source.indexOf("/* ── episode storyboard rows"),
  );
}

describe("production tab order", () => {
  it("orders tabs by the production pipeline and defaults to the asset list", () => {
    // Adjudicated 2026-09-21 (ST-05/D-016): 断言过期——实现已把默认 tab 升级为
    // URL 参数驱动（可深链），缺省仍是 asset_list；断言随行为升级而非放宽。
    expect(source).toContain(
      'const [active, setActive] = useState(searchParams?.get("tab") ?? "asset_list")',
    );
    const assetIdx = source.indexOf('{ kind: "asset_list"');
    const storyboardIdx = source.indexOf('{ kind: "storyboard_table"');
    const tracksIdx = source.indexOf('{ kind: "video_tracks"');
    const shootingIdx = source.indexOf('{ kind: "shooting_plan"');
    expect(assetIdx).toBeGreaterThan(0);
    expect(assetIdx).toBeLessThan(storyboardIdx);
    expect(storyboardIdx).toBeLessThan(tracksIdx);
    expect(tracksIdx).toBeLessThan(shootingIdx);
  });

  it("does not render the extract button in the page header", () => {
    const header = source.slice(
      source.indexOf("export default function ProductionPage"),
      source.indexOf("function assetMedia"),
    );
    // The extract button moved into the asset tab; the header only carries the
    // title + episode selector.
    expect(header).not.toContain("<ExtractAssetsButton");
  });
});

describe("episode assets panel operations", () => {
  it("exposes batch generation with selection and an overwrite-confirm gate", () => {
    const panel = assetsPanelSource();
    expect(source).toContain('from "@/lib/client/selection"');
    expect(panel).toContain('type="checkbox"');
    expect(panel).toContain("assets/generate");
    expect(panel).toContain("useConfirm");
    expect(panel).toContain("t.regenerateConfirm");
    expect(panel).toContain("replaceAll(ungenerated)");
    expect(panel).toContain("invalidateTaskSubmissionQueries(queryClient, projectId");
  });

  it("renders the extract button inside the tab, disabled once assets exist", () => {
    const panel = assetsPanelSource();
    expect(panel).toContain("<ExtractAssetsButton");
    expect(panel).toContain("disabled={assets.length > 0}");
  });

  it("regression: production asset list drifts from the asset page card layout（2026-06-21）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("assetPreviewRatio(asset, ratio)");
    expect(panel).toContain('className="asset-preview-rail');
    expect(panel).toContain("aspectRatio");
    expect(panel).toContain('className="h-auto w-full"');
    expect(panel).toContain("<AssetCardProcessing");
    expect(processingSource).toContain("t.assetDescriptionLabel");
    expect(processingSource).toContain("t.assetPromptLabel");
    expect(processingSource).toContain("<details");
    expect(processingSource).toContain("max-h-36 overflow-y-auto");
    expect(panel).not.toContain('className="w-20 shrink-0"');
  });

  it("regression: production asset card processing differs from the asset page（2026-06-23）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("<AssetCardProcessing");
    expect(panel).not.toContain('runPrompt("asset"');
    expect(processingSource).toContain("runAssetCardProcessing(api, projectId, asset.id");
    expect(processingSource).toContain("t.editPrompt");
    expect(processingSource).toContain("t.regenerate");
    expect(processingSource).toContain("t.generateImage");
  });

  it("regression: production asset and derived previews share the 16:9 asset frame（2026-06-23）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("const assetRatio = assetPreviewRatio(asset, ratio)");
    expect(source).toContain('from "@/components/AssetDerivedRows"');
    expect(panel).toContain("<AssetDerivedRows");
    expect(panel).toContain("ratio={assetRatio}");
    expect(panel).not.toContain("derivedAssetPreviewItem(derived, assetRatio)");
    expect(panel).not.toContain('"4:1"');
    expect(panel).not.toContain('"1:1"');
  });

  it("regression: production asset thumbnails open descriptions instead of prompts（2026-06-21）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("assetPreviewItem(asset, ratio)");
    expect(source).toContain("prompt: asset.prompt");
    expect(panel).not.toContain("prompt: asset.description");
    expect(panel).toContain("<AssetDerivedRows");
    expect(derivedRowsSource).toContain("derivedCandidatePreviewItem(candidate, d, ratio)");
    expect(panel).toContain("candidatePreviewItem(");
    expect(derivedRowsSource).toContain("onPreview={(candidate) =>");
  });

  it("regression: production derived asset actions stay in the shared derived rows（2026-06-29）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("renderActions={(derived) =>");
    expect(panel).toContain(
      'runPrompt("derived_asset", derived.id, Boolean(derived.prompt.trim()))',
    );
    expect(panel).not.toContain("(derivedByBase.get(asset.id) ?? []).map((derived)");
  });

  it("regression: production asset lightbox crops full images in a ratio frame（2026-06-21）", () => {
    const lightbox = readFileSync(
      fileURLToPath(new URL("../../../components/MediaLightbox.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).toContain("<SharedMediaLightbox");
    expect(lightbox).toContain("resolveMediaSrc(projectId, src)");
    expect(lightbox).toContain('className="h-full w-full object-contain"');
    expect(lightbox).toContain("t.assetPromptLabel");
  });
});
