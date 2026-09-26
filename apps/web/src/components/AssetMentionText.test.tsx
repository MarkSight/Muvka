import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AssetMentionText } from "./AssetMentionText";

describe("AssetMentionText", () => {
  it("regression: 分镜资产未复用蓝色引用高亮（20260622-分镜表布局与资产高亮.md）", () => {
    const html = renderToStaticMarkup(
      <AssetMentionText
        text="@[asset:asset-1]"
        catalog={[
          {
            assetId: "asset-1",
            assetKind: "asset",
            name: "王自如",
            type: "character",
          },
        ]}
      />,
    );

    expect(html).toContain("<mark");
    // §2.4 / §11.1: 提及高亮走信息蓝语义对（不是退役的 sky 原色）；
    // §5.1: 行内标记用登记形状 rounded-mark(2px)，不是 pill。
    expect(html).toContain("bg-accent-soft");
    expect(html).toContain("text-accent-fg");
    expect(html).toContain("rounded-mark");
    expect(html).not.toContain("bg-sky-500/15");
    expect(html).not.toContain("text-sky-300");
    expect(html).toContain("@王自如");
    expect(html).not.toContain("asset-1");
  });
});
