/**
 * 资产媒体/画幅投影 owner 的分支锁定：资产类型 → 预览媒体字段与画幅、候选分组。
 *
 * 为什么在 owner 层测：这三件事曾分散在资产库页与制作页各写一份，制作页漏掉
 * `gameplay_clip` 把它当图片（读 generatedImagePath ?? referenceImagePath）。收敛后
 * 每个分支在这里锁一次，两页只消费，不再各自为政。分支表见
 * .markgate/tasks/2026-09-26-收敛资产媒体投影三重复实现.md；kind 权威值域是
 * `@markartland/shared/enums` 的 `AssetType`（含 `gameplay_clip`）。
 */

import type { MediaCandidate } from "@/components/MediaCandidateStrip";
import { describe, expect, it } from "vitest";
import { assetMedia, assetPreviewRatio, groupMediaCandidates } from "./assetProjection";

describe("assetMedia", () => {
  it("B1: clip 是视频，读结果文件", () => {
    expect(assetMedia({ type: "clip", filePath: "storage/videos/a.mp4" })).toEqual({
      kind: "video",
      src: "storage/videos/a.mp4",
    });
  });

  it("B2: gameplay_clip 也是视频（2026-09-26 收敛前制作页把它当图片）", () => {
    // 用制作页的行形状（没有 tags/sheetKind 等字段）验证兼容。
    expect(assetMedia({ type: "gameplay_clip", filePath: "storage/videos/g.mp4" })).toEqual({
      kind: "video",
      src: "storage/videos/g.mp4",
    });
    expect(assetMedia({ type: "gameplay_clip", filePath: null })).toEqual({
      kind: "video",
      src: null,
    });
  });

  it("B3: audio 是音频，读结果文件", () => {
    expect(assetMedia({ type: "audio", filePath: "storage/audio/a.wav" })).toEqual({
      kind: "audio",
      src: "storage/audio/a.wav",
    });
  });

  it("B4: 其余类型是图片，优先生成图、退回参考图", () => {
    // 用资产库页的行形状（多 tags/sheetKind/projectDefaultVisible 字段）验证兼容；
    // 先落变量再传参，绕开对象字面量的多余属性检查（页面侧是带类型的行变量，不走该检查）。
    const assetsPageRow = {
      type: "character",
      generatedImagePath: "storage/images/gen.png",
      referenceImagePath: "storage/images/ref.png",
      tags: [],
      sheetKind: null,
      projectDefaultVisible: true,
    };
    expect(assetMedia(assetsPageRow)).toEqual({ kind: "image", src: "storage/images/gen.png" });
    expect(
      assetMedia({ type: "scene", generatedImagePath: null, referenceImagePath: "r.png" }),
    ).toEqual({ kind: "image", src: "r.png" });
    expect(
      assetMedia({ type: "prop", generatedImagePath: null, referenceImagePath: null }),
    ).toEqual({ kind: "image", src: null });
  });
});

describe("assetPreviewRatio", () => {
  it("B5: clip 与 gameplay_clip 跟随项目画幅", () => {
    expect(assetPreviewRatio({ type: "clip" }, "9:16")).toBe("9:16");
    expect(assetPreviewRatio({ type: "gameplay_clip" }, "9:16")).toBe("9:16");
  });

  it("B6: 其余类型用 assetSheetAspectForType 的素材表画幅（当前统一横向 16:9）", () => {
    expect(assetPreviewRatio({ type: "character" }, "9:16")).toBe("16:9");
    expect(assetPreviewRatio({ type: "scene" }, "9:16")).toBe("16:9");
    expect(assetPreviewRatio({ type: "audio" }, "9:16")).toBe("16:9");
  });
});

describe("groupMediaCandidates", () => {
  /** 造一条字段齐全的候选行，再按用例覆盖目标三要素。 */
  function candidate(overrides: Partial<MediaCandidate> & { id: string }): MediaCandidate {
    return { filePath: null, state: "succeeded", ...overrides };
  }

  it("B7: 按 targetKind:targetId:mediaKind 分组并保持顺序", () => {
    const a = candidate({ id: "a", targetKind: "asset", targetId: "x", mediaKind: "image" });
    const b = candidate({ id: "b", targetKind: "asset", targetId: "x", mediaKind: "image" });
    const c = candidate({ id: "c", targetKind: "asset", targetId: "y", mediaKind: "image" });
    const grouped = groupMediaCandidates([a, b, c]);
    expect([...grouped.keys()]).toEqual(["asset:x:image", "asset:y:image"]);
    expect(grouped.get("asset:x:image")?.map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("B8: 三要素缺一的候选直接跳过", () => {
    const partial = candidate({
      id: "p",
      targetKind: "asset",
      targetId: undefined,
      mediaKind: "image",
    });
    const grouped = groupMediaCandidates([partial]);
    expect(grouped.size).toBe(0);
  });
});
