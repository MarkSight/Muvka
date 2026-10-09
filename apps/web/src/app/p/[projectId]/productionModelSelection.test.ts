import { describe, expect, it } from "vitest";
import { productionModelKindForTab } from "./production/productionModelSelection";

describe("制作页模型选择器页签映射", () => {
  it.each(["asset_list", "shooting_plan", "storyboard_table"] as const)(
    "%s 使用图像模型",
    (tab) => {
      expect(productionModelKindForTab(tab)).toBe("image");
    },
  );

  it("视频轨使用视频模型", () => {
    expect(productionModelKindForTab("video_tracks")).toBe("video");
  });

  it("渠道变体与交付页不显示模型选择", () => {
    expect(productionModelKindForTab("channel_variants")).toBeNull();
    expect(productionModelKindForTab("delivery")).toBeNull();
  });
});
