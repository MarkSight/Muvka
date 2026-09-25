import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import {
  CanvasAssetConnectionLabelView,
  canvasAssetCategoryLabel,
} from "./CanvasAssetConnectionLabel";

describe("CanvasAssetConnectionLabel", () => {
  it("regression: 资产连接显示类别和蓝色名称且不暴露内部 ID（2026-06-22）", () => {
    const html = renderToStaticMarkup(
      createElement(CanvasAssetConnectionLabelView, {
        assetId: "internal-asset-id-42",
        assetKind: "asset",
        name: "王自如",
        category: "角色",
      }),
    );

    expect(html).toContain("角色 ");
    expect(html).toContain("@王自如");
    // §2.4 / §11.1: 资产名高亮是信息蓝语义对，不是退役的 sky 原色。
    expect(html).toContain("text-accent-fg");
    expect(html).not.toContain("text-sky-300");
    expect(html).toContain('title="@王自如"');
    expect(html).not.toContain("internal-asset-id-42");
  });

  it("为中英日三种界面提供单数资产类别", () => {
    expect(canvasAssetCategoryLabel("character", DICTIONARIES.zh)).toBe("角色");
    expect(canvasAssetCategoryLabel("scene", DICTIONARIES.en)).toBe("Scene");
    expect(canvasAssetCategoryLabel("prop", DICTIONARIES.ja)).toBe("小道具");
    expect(canvasAssetCategoryLabel("unknown", DICTIONARIES.zh)).toBe("");
  });
});
