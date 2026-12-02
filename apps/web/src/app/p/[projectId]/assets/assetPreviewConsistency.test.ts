/**
 * 资产库页媒体预览的一致性 tripwire：锁定「图片/视频预览一律走共享 lightbox 与共享卡片」。
 *
 * 为什么读源码而不是渲染：这是页面级 owner 的接线，渲染要跑通 react-query、i18n 和
 * 媒体路由；这里只关心调用形态（谁调谁、不再手写什么），源码文本断言更直接，也更容易
 * 定位回归。
 * 切片只认代码边界（`function X` 起到下一个顶层函数前），不认注释文本：早前拿注释文本
 * 当锚点，注释译成中文后 `indexOf` 返回 -1，切片退化成扫到文件尾、断言跟着变宽。
 * 守护的契约：预览、派生行、批处理与选择都走共享模块，页面不再各写一套。带日期的
 * 回归条目对应 docs/fixlog/20260621-资产清单展示对齐资产页.md 与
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

describe("assets media preview consistency", () => {
  const source = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
  const processingSource = readFileSync(
    fileURLToPath(new URL("../../../../components/AssetCardProcessing.tsx", import.meta.url)),
    "utf8",
  );

  const sharedLightbox = readFileSync(
    fileURLToPath(new URL("../../../../components/MediaLightbox.tsx", import.meta.url)),
    "utf8",
  );

  // 2026-09-26 收敛：媒体/画幅投影的唯一 owner，页面只 import 消费。
  const projectionOwnerSource = readFileSync(
    fileURLToPath(new URL("../../../../lib/client/assetProjection.ts", import.meta.url)),
    "utf8",
  );

  it("delegates image and video previews to the shared uncropped viewport", () => {
    const lightbox = functionSlice(source, "function AssetLightbox");
    expect(lightbox).toContain("<SharedMediaLightbox");
    expect(lightbox).toContain("preview.prompt");
    expect(lightbox).toContain("preview.name");
    expect(sharedLightbox).toContain("resolveMediaSrc(projectId, src)");
    expect(sharedLightbox).toContain('className="h-full w-full object-contain"');
    expect(sharedLightbox).toContain("<MediaPreview");
    expect(sharedLightbox).toContain('fit="contain"');
    expect(sharedLightbox).toContain("<details");
  });

  it("passes the preview item into the asset lightbox", () => {
    const call = source.slice(source.indexOf("<AssetLightbox"), source.indexOf("{createOpen && ("));

    expect(call).toContain("<AssetLightbox");
    expect(call).toContain("preview={preview}");
  });

  it("imports shared browser-safe helpers through concrete subpaths", () => {
    expect(source).not.toContain('from "@muvka/shared"');
    // 2026-09-26 收敛后页面不再直接 import projectOptions；素材表画幅由投影 owner 引入，
    // 具体子路径（不走 barrel）的约定随实现迁到 owner。
    expect(projectionOwnerSource).toContain('from "@muvka/shared/projectOptions"');
  });

  it("lets generated asset images and videos open the shared lightbox", () => {
    const card = functionSlice(source, "function AssetCard");

    expect(card).toContain("onClick={media.src ? () => onOpenPreview() : undefined}");
    expect(source).toContain("assetLightboxPreview(inspected, ratio)");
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

  it("keeps asset card media in the shared bounded preview rail", () => {
    const card = functionSlice(source, "function AssetCard");

    expect(card).toContain("<AdaptiveMediaRail");
    expect(card).toMatch(/className=\{`asset-library-preview\b/);
    expect(card.indexOf("<AdaptiveMediaRail")).toBeLessThan(
      card.indexOf('<div className="asset-library-card-body">'),
    );
    expect(card).not.toContain('className="w-20 shrink-0"');
  });

  it("regression: asset cards blur intro and prompt text with a two-line prompt clamp（2026-06-21）", () => {
    const card = functionSlice(source, "function AssetCard");

    expect(card).toContain("<AssetCardProcessing");
    expect(processingSource).toContain("t.assetDescriptionLabel");
    expect(processingSource).toContain("t.assetPromptLabel");
    expect(processingSource).toContain("<details");
    expect(processingSource).toContain("max-h-36 overflow-y-auto");
    expect(processingSource).not.toContain("line-clamp-2");
  });

  it("uses the shared asset-card processing owner", () => {
    const card = functionSlice(source, "function AssetCard");

    expect(card).toContain("<AssetCardProcessing");
    expect(card).not.toContain("saveAndRegenerate");
    expect(card).not.toContain("assets/generate");
  });

  it("regression: derived asset thumbnails use the shared 16:9 asset frame（2026-06-23）", () => {
    const card = functionSlice(source, "function AssetCard");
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

  it("regression: visual asset previews no longer branch to character or prop ratios（2026-06-23）", () => {
    // 2026-09-26 收敛：`assetPreviewRatio` 的唯一 owner 在 lib/client/assetProjection，
    // 断言随实现迁到 owner 文件；页面只 import 消费，不再本地定义。
    const helper = projectionOwnerSource.slice(
      projectionOwnerSource.indexOf("function assetPreviewRatio"),
      projectionOwnerSource.indexOf("function groupMediaCandidates"),
    );

    expect(helper).toContain("assetSheetAspectForType(asset.type)");
    expect(helper).not.toContain('"4:1"');
    expect(helper).not.toContain('"1:1"');
    expect(source).toContain('from "@/lib/client/assetProjection"');
    expect(source).not.toContain("function assetPreviewRatio");
  });

  it("wires base and derived candidates into the same lightbox preview path", () => {
    const card = functionSlice(source, "function AssetCard");

    expect(card).toContain('candidateLightboxPreview(candidate, asset.name, "image", ratio)');
    expect(card).toContain("<AssetDerivedRows");
    expect(card).not.toContain('candidateLightboxPreview(candidate, d.name, "image", ratio)');
  });

  it("applies the same AssetCard preview contract to every asset tab", () => {
    expect(source).toContain('"gameplay_clip"');
    expect(source).toContain("section.assets.map((asset) => (");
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
    expect(source).toContain("taskSubmissionErrorMessage(error, t)");
    expect(source).toContain("summary.failures.map(failureMessage)");
  });

  it("G-1-2: failure lists go through the t-aware local wrapper, not the raw 2-arg mapper", () => {
    expect(source).toContain("failureMessage as failureMessageForLocale");
    expect(source).toContain(
      "const failureMessage = (failure: TaskSubmissionFailure) => failureMessageForLocale(failure, t);",
    );
  });

  it("F-099：批量生成的失败提示点名失败资产，409 全失败体也能读到逐资产 failures", () => {
    const generate = functionSlice(source, "const generate = useMutation");
    expect(generate).toContain("requestJson<");
    expect(generate).toContain("failure.body?.failures");
    expect(generate).toContain("summary.failures.map(failureLine)");
    expect(source).toContain("function failureLine");
  });

  it("G-1-1: card chip and media rail use the adopted-result aware display state", () => {
    const card = functionSlice(source, "function AssetCard");
    expect(card).toContain("assetFailureSuppressedByAdoptedResult(asset)");
    expect(card).toContain("<StateChip state={displayState} />");
    expect(card).not.toContain("<StateChip state={asset.generationState} />");
  });

  it("keeps lightweight thumbnails in the catalog and full media above the detail actions", () => {
    const card = functionSlice(source, "function AssetCard");
    const tile = functionSlice(source, "function AssetCatalogTile");
    expect(tile).toContain('frame="micro"');
    expect(tile).not.toContain("<AssetCardProcessing");
    expect(card.indexOf("asset-library-preview")).toBeLessThan(
      card.indexOf("asset-library-card-body"),
    );
  });

  it("D-044: select-all spans every visible category and tabs carry an ungenerated badge", () => {
    expect(source).toContain("selectableUngeneratedIds(");
    expect(source).toContain("ungeneratedCountsByType(");
    expect(source).toContain("selectAllUngeneratedDisabledReason(");
    expect(source).toContain("t.assetsSelectAllUngeneratedNone");
    expect(source).toContain("t.assetsSelectAllUngeneratedBusy");
  });

  it("2026-10-09 生成失败详情收敛到任务中心 D-001：处理条不再渲染失败详情", () => {
    expect(processingSource).not.toContain("asset-failure-block");
    expect(processingSource).not.toContain("assetFailureView(");
    expect(processingSource).not.toContain("failureMessage(");
    expect(processingSource).not.toContain("t.assetsRetryGeneration");
    expect(processingSource).not.toContain("t.assetRegenerationFailedPrefix");
  });
});
