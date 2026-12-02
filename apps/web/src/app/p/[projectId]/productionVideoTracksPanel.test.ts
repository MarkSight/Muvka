/**
 * 视频轨面板批量控制的 tripwire：提示词与视频分开选择、分开生成。
 *
 * 为什么读源码而不是渲染：制作页是超大客户端组件，渲染要备齐查询与 SSE；这里断言
 * 的是「哪些集合喂给哪些回调」和「手动建轨按钮不得回来」这类结构事实。
 * 切片只认代码边界（`function EpisodeTracksPanel` 起到下一个顶层函数前），不认注释文本：
 * 早前拿分节线当锚点，分节线译成中文后 `indexOf` 返回 -1，切片退化成扫到文件尾。
 * 守护的契约：提示词批处理与视频批处理各自的未生成集合、已选集合与生成回调；视频生成
 * 带覆盖确认；失败摘要与任务失效接线；分镜入库后由服务端投影出轨道，页面不得再有手动
 * 建轨按钮或 mutation。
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

describe("video tracks panel batch controls", () => {
  it("separates prompt and video batch selection/generation", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    expect(panel).toContain("const trackBusy = (tr: Track) =>");
    expect(panel).toContain("isVideoPromptTaskActive(taskRows, tr.id)");
    expect(panel).toContain("isVideoTaskActive(taskRows, tr.id)");
    expect(panel).toContain("const promptUngenerated = tracks");
    expect(panel).toContain(".filter((tr) => !tr.prompt && !trackBusy(tr))");
    expect(panel).toContain("const videoUngenerated = tracks");
    expect(panel).toContain("isTrackVideoUngenerated(tr, candidatesByTrack.get(tr.id) ?? [])");
    expect(panel).toContain("const selectedPromptIds = tracks");
    expect(panel).toContain("const selectedVideoIds = tracks");
    expect(panel).toContain("onGeneratePrompts={() => runPrompt(selectedPromptIds)}");
    expect(panel).toContain("replaceAll(promptUngenerated)");
    expect(panel).toContain("replaceAll(videoUngenerated)");
    // 视频生成走确认门槛（覆盖保护）。
    expect(panel).toContain("onGenerateVideos={() => runVideos(selectedVideoIds)}");
  });

  it("uses the page-level video model for every video generation request", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    expect(panel).toContain("videoModel: string | null;");
    expect(panel).toContain("model: videoModel");
    expect(panel).toContain("videoModel ?? track.model ??");
    expect(source).toContain('data-testid="production-model-selector"');
    expect(source).toContain('kind="video"');
    expect(source).toContain("videoModel={manualVideoModel ? videoModel : null}");
    expect(source).toContain("<ProductionVideoModelControl");
  });

  it("surfaces track prompt batch failures and invalidates tasks", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    expect(panel).toContain("summary.failures.map(failureMessage)");
    expect(panel).toContain("invalidateTaskSubmissionQueries(queryClient, projectId");
  });

  it("builds tracks automatically — no manual build-tracks button or mutation", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    // 当前步骤给出制作目标，每张轨道卡都能按轨道名称和序号辨识。
    expect(panel).toContain("t.productionMakeClips");
    expect(panel).toContain("aria-label={`${t.videoTracks} #${track.order + 1}`}");
    expect(panel).not.toContain("t.buildTracks");
    expect(panel).not.toContain("build.mutate()");
    expect(panel).not.toContain('method: "POST",\n        json: { scriptEpisodeId: episodeId }');
  });

  it("regression: video track prompts and references show named mentions instead of ids（2026-06-21）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    expect(panel).toContain("trackReferences: TrackReference[];");
    expect(panel).toContain("const assetCatalog = buildAssetMentionCatalog(");
    expect(panel).toContain("<AssetMentionText text={track.prompt} catalog={assetCatalog} />");
    expect(panel).toContain("<TrackReferenceMentionChips");
    expect(panel).toContain("model={track.model}");
  });
  it("regression: 视频轨首屏先渲染轨道，连续性折叠在轨道之后（2026-10-06）", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    const tracksAt = panel.indexOf("trackPage.items.map((track) => {");
    const collapsedAt = panel.indexOf(
      "<CollapsibleDiagnostics label={t.productionContinuityDetails}>",
    );
    expect(tracksAt).toBeGreaterThan(-1);
    expect(collapsedAt).toBeGreaterThan(tracksAt);
    // 面板只允许出现在折叠区里：折叠区之前不得挂载。
    expect(panel.indexOf("<VisualContinuityPanel")).toBeGreaterThan(collapsedAt);
  });
});

describe("video tracks continuity asset names (F-124)", () => {
  it("连续性主体名补项目级资产名：主角等跨集资产不在本集清单里", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = functionSlice(source, "function EpisodeTracksPanel");

    expect(panel).toContain("/assets?view=summary");
    expect(panel).toContain("mergeAssetMentionCatalogs(");
  });
});
