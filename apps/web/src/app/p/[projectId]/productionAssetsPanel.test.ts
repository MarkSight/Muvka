/**
 * 制作页资产面板的 tripwire：tab 顺序、批量生成门槛与资产卡片复用共享 owner。
 *
 * 为什么读源码而不是渲染：制作页是超大客户端组件，渲染它要备齐整套查询与 SSE；
 * 这里断言的是「页面里调了谁、没写什么」这类结构事实，源码文本断言更直接、定位更快。
 * 切片只认代码边界（`function EpisodeAssetsPanel` 起到下一个顶层函数前），不认注释文本：
 * 早前拿分节线当锚点，分节线译成中文后 `indexOf` 返回 -1，切片退化成扫到文件尾。
 * 守护的契约：tab 顺序按用户固定裁决排（asset_list → shooting_plan → storyboard_table →
 * video_tracks，2026-10-09 二次裁定，取代同日早前的「分镜表在前」），抽取按钮只在资产 tab 内；
 * 批处理带覆盖确认；资产卡片处理、派生行、
 * 预览画幅一律走共享模块。带日期的回归条目对应
 * docs/fixlog/20260621-资产清单展示对齐资产页.md 与
 * docs/fixlog/20260623-制作页资产卡片处理入口不一致.md。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 取 `function <声明>` 之后到下一个顶层函数声明之前的源码。
 *
 * 用代码边界当锚点：注释里的分节线改措辞就会失配，而失配时 `indexOf` 返回 -1，
 * `slice` 会一路取到文件末尾，断言会悄悄变宽。
 */
function functionSlice(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  const end = source.indexOf("\nfunction ", start + 1);
  return source.slice(start, end === -1 ? undefined : end);
}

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
  return functionSlice(source, "function EpisodeAssetsPanel");
}

describe("production tab order", () => {
  it("orders tabs by the production pipeline and defaults to the asset list", () => {
    // 2026-09-21 裁定（ST-05/D-016）：断言过期——实现已把默认 tab 升级为
    // URL 参数驱动（可深链），缺省仍是 asset_list；断言随行为升级而非放宽。
    expect(source).toContain(
      'const [active, setActive] = useState(searchParams?.get("tab") ?? "asset_list")',
    );
    const assetIdx = source.indexOf('{ kind: "asset_list"');
    const storyboardIdx = source.indexOf('{ kind: "storyboard_table"');
    const tracksIdx = source.indexOf('{ kind: "video_tracks"');
    const shootingIdx = source.indexOf('{ kind: "shooting_plan"');
    expect(assetIdx).toBeGreaterThan(0);
    expect(assetIdx).toBeLessThan(shootingIdx);
    expect(shootingIdx).toBeLessThan(storyboardIdx);
    expect(storyboardIdx).toBeLessThan(tracksIdx);
  });

  it("does not render the extract button in the page header", () => {
    const header = source.slice(
      source.indexOf("export default function ProductionPage"),
      // 2026-09-26 收敛后 `function assetMedia` 等本地定义已迁到 lib/client/assetProjection，
      // 页头切片的终点锚点改用资产小节的行类型声明。
      source.indexOf("interface Asset"),
    );
    // 抽取按钮已移进资产 tab；页头只留标题 + 分集选择器。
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

  it("routes every image generation through the page-level model picker（2026-10-09 制作页跨页签模型选择）", () => {
    const panel = assetsPanelSource();
    // 选择器已上移到页面级；资产面板只消费 imageModel，不再自己持有选择器或恢复默认按钮。
    expect(panel).not.toContain("<ModelPicker");
    expect(panel).not.toContain("t.slot_image");
    expect(panel).not.toContain("genBarRestoreDefault");
    expect(panel).toContain("imageModel: string | null;");
    // 批量生成与单卡处理条都消费同一个显式 ref；没有选择时保持服务端默认（model: null）。
    expect(panel).toContain("model: imageModel");
    expect(panel).toContain("model={imageModel}");
    expect(source).toContain('from "./productionImageModel"');
    // 页面级选择器复用 owner 口径的 ModelPicker，并对资产页启用 ComfyUI 图像模型族折叠。
    expect(source).toContain('data-testid="production-model-selector"');
    expect(source).toContain("<ModelPicker");
    expect(source).toContain('kind="image"');
    expect(source).toContain('scope="owner"');
    expect(source).toContain("comfyImageFamily");
    expect(source).toContain("storedTextModelToPickerValue(imageModel)");
    expect(source).toContain("pickerValueToStoredTextModel(next)");
    expect(source).toContain("imageModel={imageModel}");
  });

  it("renders the extract button inside the tab, disabled once assets exist", () => {
    const panel = assetsPanelSource();
    expect(panel).toContain("<ExtractAssetsButton");
    expect(panel).toContain("disabled={assets.length > 0}");
  });

  it("regression: production asset list drifts from the asset page card layout（2026-06-21）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("assetPreviewRatio(asset, ratio)");
    expect(panel).toContain("<AdaptiveMediaRail");
    expect(panel).toContain("<AssetCardProcessing");
    expect(processingSource).toContain("t.assetDescriptionLabel");
    expect(processingSource).toContain("t.assetPromptLabel");
    expect(processingSource).toContain("<details");
    expect(processingSource).toContain("max-h-36 overflow-y-auto");
    expect(panel).not.toContain('className="w-20 shrink-0"');
  });

  it("regression: media and ratio projections come from the shared owner only（2026-09-26）", () => {
    // `assetMedia`/`assetPreviewRatio`/`groupMediaCandidates` 曾在两页各写一份且漂移
    // （制作页漏掉 gameplay_clip 把它当图片）；收敛到 lib/client/assetProjection 后，
    // 页面只允许 import 消费，禁止再出现本地定义。
    expect(source).toContain('from "@/lib/client/assetProjection"');
    expect(source).not.toContain("function assetMedia");
    expect(source).not.toContain("function assetPreviewRatio");
    expect(source).not.toContain("function groupMediaCandidates");
  });

  it("regression: production asset card processing differs from the asset page（2026-06-23）", () => {
    const panel = assetsPanelSource();

    expect(panel).toContain("<AssetCardProcessing");
    expect(panel).not.toContain('runPrompt("asset"');
    expect(processingSource).toContain(
      "runAssetCardProcessing(requestAssetGenerate, projectId, asset.id",
    );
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

  it("regression: derived rows keep an image generation entry, not just a prompt button（2026-10-09）", () => {
    const panel = assetsPanelSource();
    // 2026-10-09：衍生行原先只有「重新生成提示词」，由「分析衍生资产」创建的衍生资产因此永远停在
    // 待处理 / 尚未生成，资产清单里无法继续。出图入口与它的活跃态、覆盖确认、分流口径一并钉住。
    expect(panel).toContain("isDerivedAssetImageTaskActive(taskRows, derived.id)");
    expect(panel).toContain("runGenerateDerivedImage(derived)");
    expect(panel).toContain("derived.generatedImagePath ? t.regenerate : t.generateImage");
    expect(panel).toContain("derivedAssetIds: [derived.id]");
    expect(panel).toContain(
      'promptMode: hasImage || !derived.prompt.trim() ? "regenerate" : "reuse"',
    );
    expect(panel).toContain("confirmRegenerate(hasImage");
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

describe("episode assets panel readability (F-041 / F-075 / F-076)", () => {
  it("renders the asset cards before the continuity diagnostics, which start collapsed", () => {
    const panel = assetsPanelSource();
    const cards = panel.indexOf("<AdaptiveMediaRail");
    const diagnostics = panel.indexOf("<CollapsibleDiagnostics");
    expect(cards).toBeGreaterThan(0);
    expect(diagnostics).toBeGreaterThan(cards);
    // 两个连续性面板都在折叠容器之后出现，首屏不再是诊断。
    expect(panel.indexOf('kind="asset"')).toBeGreaterThan(diagnostics);
    expect(panel.indexOf('kind="derived_asset"')).toBeGreaterThan(diagnostics);
    expect(source).toContain("const [open, setOpen] = useState(false);");
  });

  it("shows skeleton cards while the asset list loads and badges sheets as design sheets", () => {
    const panel = assetsPanelSource();
    expect(panel).toContain("data.isLoading");
    expect(panel).toContain("skeleton-block");
    expect(panel).toContain("ratioLabel={");
    expect(panel).toContain("t.assetSheetBadge");
  });

  it("keeps each production asset on its own row, including loading（2026-10-20 用户裁定）", () => {
    const panel = assetsPanelSource();
    // 2026-10-20 用户裁定取代双列：加载骨架和资产列表均为单列。
    expect(panel.match(/className="grid grid-cols-1 gap-3"/g)).toHaveLength(2);
    expect(panel).not.toContain("xl:grid-cols-2");
    expect(panel).not.toContain("2xl:grid-cols-3");
  });
});

describe("candidate adoption, cross-storyboard selection and duration notice (T-E05-F12-001)", () => {
  const storyboardPanel = () => functionSlice(source, "function EpisodeStoryboardTable");

  it("adopts candidates through the shared gate-confirming flow in both candidate panels", () => {
    expect(source).toContain('from "./candidateAdoption"');
    for (const panel of [assetsPanelSource(), storyboardPanel()]) {
      expect(panel).toContain("adoptCandidateWithGateConfirm");
      // 旧写法：裸 PATCH，遇到视觉门警告只能显示错误、没有确认路径。
      expect(panel).not.toMatch(
        /selectCandidate = useMutation\(\{\s*mutationFn: \(candidateId: string\) =>\s*api\(/,
      );
    }
  });

  it("counts storyboard-referenced assets outside the episode list in select-all-ungenerated", () => {
    const panel = assetsPanelSource();
    expect(panel).toContain("storyboardReferencedExtraAssets");
    expect(panel).toContain('["episode-storyboard-table", projectId, episodeId]');
  });

  it("shows a notice when track generation adjusted durations", () => {
    expect(source).toContain("durationAdjustmentCount");
    expect(source).toContain("productionDurationAdjusted");
  });
});

describe("asset card state with an adopted result (T-E01-F10-001)", () => {
  it("shows the adopted-result aware state on the chip and the media rail", () => {
    const panel = assetsPanelSource();
    expect(panel).toContain("assetFailureSuppressedByAdoptedResult(asset)");
    expect(panel).toContain("<StateChip state={displayState} />");
    expect(panel).not.toContain("<StateChip state={asset.generationState} />");
  });
});

describe("asset generation failure naming and locale (T-E03-F10-001)", () => {
  it("reads the 409 failures body and names the failed assets like the assets page", () => {
    const panel = assetsPanelSource();
    expect(panel).toContain("requestJson");
    expect(panel).toContain("failure.body?.failures?.length");
    expect(panel).toContain("failure.name");
    expect(panel).toContain("summary.failures.map(failureLine)");
  });

  it("passes the locale to diagnosticReasonText for storyboard prompt failures", () => {
    expect(source).toMatch(/diagnosticReasonText\(promptFailure, t, \{ locale \}\)/);
  });
});
