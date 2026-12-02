/**
 * 视频轨预览媒体的分支判定（取用图还是静帧、视频还是图片）与制作页行接线的 tripwire。
 *
 * 为什么用源码断言而不是运行时断言：第二条 describe 守的是「生产页用同一次判定喂
 * src/kind/state 与点开放大入口」这类跨文件接线；整页渲染要准备查询、i18n、媒体 mock 一大套，
 * 源码断言能直接点名漏接的 prop。
 *
 * 契约来源：docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 的分支表第 9、10 行
 * （失败轨不得显示可点开的误导图片）。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { trackPreviewMedia } from "./trackPreviewMedia";

const productionSource = readFileSync(
  fileURLToPath(new URL("../../app/p/[projectId]/production/page.tsx", import.meta.url)),
  "utf8",
);

describe("video track preview media", () => {
  it("row 9: a chosen take survives a later failed regeneration (B1)", () => {
    expect(
      trackPreviewMedia({
        trackState: "failed",
        storyboardImagePath: "storage/images/sb.png",
        result: { filePath: "storage/videos/take.mp4", state: "succeeded" },
      }),
    ).toEqual({ src: "storage/videos/take.mp4", kind: "video", state: "succeeded" });
  });

  it("row 10: a failed track with no take shows no picture at all", () => {
    expect(
      trackPreviewMedia({
        trackState: "failed",
        storyboardImagePath: "storage/images/sb.png",
        result: null,
      }),
    ).toEqual({ src: null, kind: "image", state: "failed" });
  });

  it("still uses the storyboard still-frame while a track is pending (B2)", () => {
    for (const trackState of ["idle", "queued", "generating"]) {
      expect(
        trackPreviewMedia({
          trackState,
          storyboardImagePath: "storage/images/sb.png",
          result: null,
        }),
      ).toEqual({ src: "storage/images/sb.png", kind: "image", state: trackState });
    }
  });

  it("reports the take's own state, not the track's", () => {
    expect(
      trackPreviewMedia({
        trackState: "succeeded",
        storyboardImagePath: null,
        result: { filePath: "storage/videos/take.mp4", state: "failed" },
      }).state,
    ).toBe("failed");
  });
});

describe("production track row wiring (source tripwire)", () => {
  it("feeds src, kind, state and the lightbox entry from one decision", () => {
    expect(productionSource).toContain(
      'import { trackPreviewMedia } from "@/lib/client/trackPreviewMedia"',
    );
    expect(productionSource).toContain("const previewMedia = trackPreviewMedia({");
    expect(productionSource).toContain("src={previewMedia.src}");
    expect(productionSource).toContain("kind={previewMedia.kind}");
    expect(productionSource).toContain("state={previewMedia.state}");
    // 点开放大的入口跟着同一个 src：失败轨没有可打开的误导性图片。
    const sourceProp = productionSource.indexOf("src={previewMedia.src}");
    const trackPreview = productionSource.slice(sourceProp, productionSource.indexOf("/>", sourceProp));
    expect(trackPreview).toMatch(/onClick=\{\s*previewMedia\.src\s*\?\s*\(\) =>\s*setPreview\(/);
    expect(trackPreview).toContain("src: previewMedia.src");
    expect(trackPreview).toMatch(/\}\)\s*:\s*undefined/);
  });
});
