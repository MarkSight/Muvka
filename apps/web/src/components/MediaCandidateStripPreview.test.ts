/**
 * 候选条的预览接线：单张候选能把宿主的预览回调传下去，制作页的分镜与视频轨两处都接上了。
 *
 * 为什么用源码断言：`onPreview` 是可选回调，接线对不对只有在制作页里点开灯箱才看得出来；这里守的是
 * 「接线存在、判空存在、字段来自哪里」这条静态形状，读源码文本就够。
 * 切片锚点：制作页按 `function EpisodeStoryboardTable` → `interface Track`、`function EpisodeTracksPanel` →
 * `function VideoTrackBatchToolbar` 切出面板段落再匹配；锚点是 `production/page.tsx` 的函数声明原文，改函数
 * 名会连带改断言，改不动就说明断言失配。
 * 守护的契约：`MediaCandidateStrip` 只在 `candidate.filePath` 有值且传了 `onPreview` 时才给点击回调；
 * 分镜接线 `src` 取 `candidate.filePath as string`、`prompt` 取 `row.visualPrompt` 经资产名替换（`promptWithAssetNames`）；视频轨接线带
 * `kind: "video"`、标题取 `#${track.order + 1}`、`prompt` 取 `track.prompt`。
 * 被扫描文件：`MediaCandidateStrip.tsx` 与 `app/p/[projectId]/production/page.tsx` 的文件头登记了各自的
 * 注释禁区。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("MediaCandidateStrip preview behavior", () => {
  it("lets image and video candidates open the host preview", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./MediaCandidateStrip.tsx", import.meta.url)),
      "utf8",
    );

    expect(source).toContain("onPreview?: (candidate: MediaCandidate) => void");
    expect(source).toContain(
      "candidate.filePath && onPreview ? () => onPreview(candidate) : undefined",
    );
  });

  it("wires storyboard image candidates to the production lightbox", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeStoryboardTable"),
      source.indexOf("interface Track"),
    );

    expect(panel).toContain("onPreview={(candidate) =>");
    expect(panel).toContain("src: candidate.filePath as string");
    expect(panel).toContain("prompt: promptWithAssetNames(row.visualPrompt, assetCatalog)");
  });

  it("wires video track candidates to the production lightbox", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    const panel = source.slice(
      source.indexOf("function EpisodeTracksPanel"),
      source.indexOf("function VideoTrackBatchToolbar"),
    );

    expect(panel).toContain("onPreview={(candidate) =>");
    expect(panel).toContain('kind: "video"');
    expect(panel).toContain("title: `#${track.order + 1}`");
    expect(panel).toContain("prompt: track.prompt");
  });
});
