import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function storyboardTableSource(): string {
  const source = productionSource();
  // The merged storyboard surface spans from EpisodeStoryboardTable up to the
  // next top-level declaration (the video-track interfaces).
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

  it("exposes the storyboard panel operations inline on the table rows", () => {
    const table = storyboardTableSource();
    // Batch toolbar with independent image/audio "select ungenerated" sets.
    expect(table).toContain("<StoryboardBatchToolbar");
    expect(table).toContain("const imageUngenerated = rows");
    expect(table).toContain("const audioUngenerated = rows");
    expect(table).toContain('type="checkbox"');
    expect(table).toContain("aria-label={t.selectAllRows}");
    expect(table).not.toContain("aria-label={t.selectAllUngenerated}");
    // Per-row image and audio generation routed through the overwrite-confirm gate.
    expect(table).toContain("runImages([row.id])");
    expect(table).toContain("runAudio([row.id])");
    // Media-candidate pickers for selecting a generated take.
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
    expect(table).toContain("flex flex-nowrap items-center gap-1.5 whitespace-nowrap");
    expect(table).toContain("btn-ghost shrink-0 whitespace-nowrap");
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
});
