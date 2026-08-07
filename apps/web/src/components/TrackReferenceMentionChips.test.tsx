import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../lib/i18n/dictionaries";
import { TrackReferenceMentionChips, trackReferenceDisplay } from "./TrackReferenceMentionChips";

describe("TrackReferenceMentionChips", () => {
  it("regression: 轨道输入引用复用统一资产高亮且不暴露内部 ID（20260628）", () => {
    const html = renderToStaticMarkup(
      <TrackReferenceMentionChips
        refs={[
          {
            videoTrackId: "track-1",
            sourceKind: "asset",
            sourceId: "internal-asset-id-42",
            role: "reference",
            order: 0,
          },
        ]}
        catalog={[
          {
            assetId: "internal-asset-id-42",
            assetKind: "asset",
            name: "李明",
            type: "character",
          },
        ]}
        t={DICTIONARIES.zh}
      />,
    );

    expect(html).toContain("<mark");
    expect(html).toContain("bg-sky-500/15");
    expect(html).toContain("text-sky-300");
    expect(html).toContain("@李明");
    expect(html).not.toContain("internal-asset-id-42");
  });

  it("保留分镜图和未登记音频的普通引用标签", () => {
    expect(
      trackReferenceDisplay(
        {
          videoTrackId: "track-1",
          sourceKind: "storyboard_image",
          sourceId: "storyboard-1",
          role: "first_frame",
          order: 0,
        },
        [],
        DICTIONARIES.zh,
      ),
    ).toEqual({ kind: "plain", label: DICTIONARIES.zh.refFirstFrame });

    expect(
      trackReferenceDisplay(
        {
          videoTrackId: "track-1",
          sourceKind: "audio",
          sourceId: "missing-audio-id",
          role: "voice",
          order: 1,
        },
        [],
        DICTIONARIES.zh,
      ),
    ).toEqual({ kind: "plain", label: DICTIONARIES.zh.audio });
  });

  it("三视图回退参考显示并排三人的风险提示", () => {
    const html = renderToStaticMarkup(
      <TrackReferenceMentionChips
        refs={[
          {
            videoTrackId: "track-1",
            sourceKind: "asset",
            sourceId: "three-view-id",
            role: "reference_image",
            order: 0,
            referenceWarning: "three_view_fallback",
          },
        ]}
        catalog={[
          {
            assetId: "three-view-id",
            assetKind: "asset",
            name: "三视图角色",
            type: "character",
          },
        ]}
        t={DICTIONARIES.zh}
      />,
    );

    expect(html).toContain("参考为三视图，画面可能出现并排三人");
  });
});
