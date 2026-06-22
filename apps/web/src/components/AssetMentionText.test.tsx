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
    expect(html).toContain("bg-sky-500/15");
    expect(html).toContain("text-sky-300");
    expect(html).toContain("@王自如");
    expect(html).not.toContain("asset-1");
  });
});
