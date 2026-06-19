import { describe, expect, it } from "vitest";
import {
  STORYBOARD_COLUMNS,
  STORYBOARD_TABLE_HEADERS,
  classifyStoryboardHeader,
} from "../storyboardColumns.js";

describe("storyboard column manifest", () => {
  it("round-trips every canonical header back to its own column", () => {
    for (const col of STORYBOARD_COLUMNS) {
      expect(classifyStoryboardHeader(col.header)).toBe(col.key);
    }
  });

  it("exposes the canonical header row in manifest order", () => {
    expect(STORYBOARD_TABLE_HEADERS).toEqual([
      "关联资产ID",
      "关联资产名称",
      "画面描述",
      "场景",
      "时长",
      "景别",
      "运镜",
      "角色动作",
      "朝向",
      "空间关系",
      "情绪",
      "台词",
      "音效",
      "序号",
    ]);
  });

  it("classifies asset id columns before the broader asset-name column", () => {
    // Order is load-bearing: "关联资产ID" must not be swallowed by the "资产" name check.
    expect(classifyStoryboardHeader("关联资产ID")).toBe("assetIds");
    expect(classifyStoryboardHeader("资产 ID")).toBe("assetIds");
    expect(classifyStoryboardHeader("关联资产名称")).toBe("assetNames");
    expect(classifyStoryboardHeader("资产")).toBe("assetNames");
  });

  it("normalizes case and whitespace, and matches English aliases", () => {
    expect(classifyStoryboardHeader("  Visual  ")).toBe("visual");
    expect(classifyStoryboardHeader("Camera Movement")).toBe("cameraMovement");
    expect(classifyStoryboardHeader("Duration")).toBe("duration");
    expect(classifyStoryboardHeader("#")).toBe("order");
  });

  it("returns null for unrelated headers", () => {
    expect(classifyStoryboardHeader("数量")).toBeNull();
    expect(classifyStoryboardHeader("价格")).toBeNull();
  });
});
