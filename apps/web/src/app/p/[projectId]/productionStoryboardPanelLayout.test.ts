/**
 * 合并后分镜表的 tripwire：结构、面板操作、实时流预览与两处历史回归。
 *
 * 为什么读源码而不是渲染：分镜表是制作页里的一块超大 JSX，渲染它要备齐查询、
 * SSE 与字典；这里断言的是调用形态与类名契约，源码文本断言更直接。
 * 守护的契约：结构化表格布局与行内面板操作（批量工具栏、独立图片/音频未生成集合、
 * 覆盖确认门槛、候选选择器）；缩略图走共享 lightbox；写入前用生成流预览行；
 * 两条带日期的回归对应 docs/fixlog/20260622-分镜表布局与资产高亮.md。
 * 切片锚点用函数名与 `interface Track`，改页面结构时同步。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function storyboardTableSource(): string {
  const source = productionSource();
  // 合并后的分镜界面从 EpisodeStoryboardTable 一直延伸到下一个顶层声明
  // （视频轨的接口）。
  return source.slice(
    source.indexOf("function EpisodeStoryboardTable"),
    source.indexOf("interface Track"),
  );
}

function productionSource(): string {
  return readFileSync(fileURLToPath(new URL("./production/page.tsx", import.meta.url)), "utf8");
}

describe("merged storyboard table", () => {
  it("renders the structured shot table layout", () => {
    const table = storyboardTableSource();
    expect(table).toContain("<table");
    expect(table).toContain("{t.visualPrompt}");
    expect(table).toContain("{t.shotSize}");
  });

  it("owns the continuity confirmation in an explicit mutateAsync path (F-055)", () => {
    const table = storyboardTableSource();
    // 确认框与 confirmed:true 重提由显式调用路径持有，不放在 mutation 的 onError 里做异步 UI。
    expect(table).toContain("const submitImages = async");
    expect(table).toContain("submitWithContinuityConfirmation(");
    expect(table).toContain("generateImages.mutateAsync({ storyboardIds, confirmed })");
    expect(table).toContain("requestJson<");
    expect(table).toContain("result.failure.body.failures");
    expect(table).not.toContain("onError: async");
    // 「生成所选图片」一次提交全部所选，不再切 4 个一批。
    expect(table).toContain("runImages(selectedImageIds)");
    expect(table).not.toContain("selectedImageIds.slice(");
  });

  it("keeps the table readable and puts continuity diagnostics after it, collapsed (F-054 / F-048)", () => {
    const table = storyboardTableSource();
    const source = productionSource();
    // 提示词默认 3 行并可展开；缩略图保持 §7.3 F1 的 72px 档（由 productionSurface.tokens.test 锁定）；前两列吸左。
    expect(table).toContain("<ClampedPrompt");
    expect(source).toContain('"line-clamp-3"');
    expect(table).toContain('className="w-[4.5rem]"');
    expect(table).toContain("sticky left-0 z-content");
    expect(table).toContain("sticky left-9 z-content");
    // 诊断面板在表格之后，并包在默认折叠的容器里（首屏是分镜表）。
    const panel = table.indexOf('kind="storyboard"');
    expect(panel).toBeGreaterThan(table.indexOf("</table>"));
    expect(table.lastIndexOf("<CollapsibleDiagnostics", panel)).toBeGreaterThan(
      table.indexOf("</table>"),
    );
    expect(source).toContain("const [open, setOpen] = useState(false);");
  });

  it("exposes the storyboard panel operations inline on the table rows", () => {
    const table = storyboardTableSource();
    // 批量工具栏带两套互不相干的「选中未生成」集合：图片与音频。
    expect(table).toContain("<StoryboardBatchToolbar");
    // 2026-10-14 起两套集合经任务预索引 + useMemo 派生（O(tasks) 预索引替代逐行 some 扫描）。
    expect(table).toContain("const imageUngenerated = useMemo(");
    expect(table).toContain("const audioUngenerated = useMemo(");
    expect(table).toContain("activeStoryboardTaskIds(");
    expect(table).toContain('type="checkbox"');
    expect(table).toContain("aria-label={t.selectAllRows}");
    expect(table).not.toContain("aria-label={t.selectAllUngenerated}");
    // 每一行的图片与音频生成都走覆盖确认门槛。
    expect(table).toContain("runImages([row.id])");
    expect(table).toContain("runAudio([row.id])");
    // 选中某一版生成结果的媒体候选选择器。
    expect(table).toContain("<MediaCandidateStrip");
    expect(table).toContain("selectCandidate.mutate");
  });

  it("lets storyboard thumbnails open the shared media lightbox", () => {
    const table = storyboardTableSource();
    expect(table).toContain("const [preview, setPreview] = useState<PreviewItem | null>(null)");
    expect(table).toContain("row.imagePath");
    expect(table).toContain("onClick={");
    expect(table).toContain("setPreview({");
    expect(table).toContain("<MediaLightbox");
    expect(table).toContain('viewport="square"');
  });

  it("surfaces live storyboard row writes before the table refetches", () => {
    const table = storyboardTableSource();
    expect(table).toContain("useGenerationStream(`storyboard:${episodeId}`)");
    expect(table).toContain("const storyboardStreamByNum = useGenerationStream");
    expect(table).toContain("const activeStoryboardStream =");
    expect(table).toContain("const storyboardStreamPreview = isStreaming(activeStoryboardStream)");
    expect(table).toContain("formatStoryboardStreamItem(item, index)");
    expect(table).toContain("{storyboardStreamPreview}");
    expect(table.indexOf("{storyboardStreamPreview}")).toBeLessThan(
      table.indexOf("<StoryboardBatchToolbar"),
    );
  });

  it("regression: 分镜表列空白挤压按钮且底部未贴合（20260622-分镜表布局与资产高亮.md）", () => {
    const table = storyboardTableSource();
    expect(table).toContain("min-w-[1380px] table-fixed");
    expect(table).toContain("min-h-0 flex-1 overflow-hidden");
    expect(table).toContain('className="h-full overflow-auto"');
    expect(table).not.toContain("max-h-[calc(100vh-260px)]");
    // 2026-10-14 起操作行改 flex-wrap（固定列宽下按钮放不下时在列内折行，
    // 不再 nowrap 硬挤到相邻状态列）。
    expect(table).toContain("flex flex-wrap items-center gap-1.5");
    expect(table).toContain("btn-ghost whitespace-nowrap");
  });

  it("regression: 分镜资产未复用蓝色引用高亮（20260622-分镜表布局与资产高亮.md）", () => {
    const source = productionSource();
    const assetRefs = source.slice(
      source.indexOf("function AssetRefChips"),
      source.indexOf("function ExtractAssetsButton"),
    );
    expect(assetRefs).toContain("<AssetMentionText");
    expect(assetRefs).toContain("text={`@[asset:${link.assetId}]`}");
    expect(assetRefs).not.toContain("resolveAssetLabel");
  });

  it("routes storyboard task creation through task submission invalidation", () => {
    const source = productionSource();
    const table = storyboardTableSource();
    expect(source).toContain('from "@/lib/client/taskSubmission"');
    expect(table).toContain("invalidateTaskSubmissionQueries(queryClient, projectId");
    expect(table).toContain("summary.failures.map(failureMessage)");
  });

  it("labels image references vs mentions and resolves asset names beyond the episode list (F-099 / F-102)", () => {
    const source = productionSource();
    const table = storyboardTableSource();
    const assetRefs = source.slice(
      source.indexOf("function AssetRefChips"),
      source.indexOf("function ExtractAssetsButton"),
    );
    expect(assetRefs).toContain("classifyStoryboardAssetLinks(");
    expect(assetRefs).toContain("t.storyboardAssetImageRef");
    expect(assetRefs).toContain("t.storyboardAssetMention");
    expect(assetRefs).toContain("t.storyboardAssetSetImageRef");
    // 设为图参考走既有分镜编辑 PATCH，按新顺序写回 associatedAssetsIds。
    expect(table).toContain("promoteStoryboardAssetToImageReference(");
    expect(table).toContain("associatedAssetsIds");
    // 本集清单之外的资产名来自项目资产只读查询，并规范化裸 ast_ id。
    expect(table).toContain("mergeAssetMentionCatalogs(");
    expect(source).toContain("canonicalizeBareAssetIds(");
  });
  it("regression: 分镜表资产名被截成「@…」、状态与操作列被裁（F-111 / F-112，2026-10-06 第 4 轮真实数据）", () => {
    const source = productionSource();
    const table = storyboardTableSource();
    const assetRefs = source.slice(
      source.indexOf("function AssetRefChips"),
      source.indexOf("function ExtractAssetsButton"),
    );
    // 名称独占一行并允许两行换行，完整名称由 mark 的 title 兜底；徽标放在名称下方，不再与名称抢宽。
    expect(assetRefs).toContain("line-clamp-2 break-words");
    expect(assetRefs).not.toContain("min-w-0 truncate whitespace-nowrap");
    expect(assetRefs).toContain("flex-col");
    // 资产列宽度足以容纳两行名称（不再是 8.125rem）。
    expect(table).not.toContain('<col className="w-[8.125rem]" />');
    // 操作列不得吸右：吸右会压住资产列（第 5 轮 1440 宽真实截图，资产名只剩 1 个字），靠横向滚动到达。
    expect(table).not.toContain("sticky right-0");
  });
});
