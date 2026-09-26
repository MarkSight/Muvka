/**
 * `assetPrompt` 确定性辅助函数的契约回归：三视图姿势模板、打磨判定与提示词编译。
 *
 * 守护的契约：`buildThreeViewPosePrompt` 的单姿势模板必须带上「只取一个身位」「同一角色身份」
 * 与配色约束；`promptLooksPolished` 能区分「场景里的一句人物描写」与「可复用的资产设定提示词」；
 * `compileAssetImagePrompt` 把薄描写包进强制的设定图结构，同时保留原文。
 * 纯函数，不读数据库、不调用模型；断言里的中文串就是提示词模板本身。
 */
import { describe, expect, it } from "vitest";
import {
  THREE_VIEW_POSE_NAMES,
  buildThreeViewPosePrompt,
  compileAssetImagePrompt,
  isArtManualAssetType,
  promptLooksPolished,
} from "./assetPrompt";

describe("asset prompt deterministic helpers", () => {
  it("builds one-pose prompts that preserve identity and palette", () => {
    expect(THREE_VIEW_POSE_NAMES).toEqual(["正面全身", "半身近景", "战斗姿态"]);
    const prompt = buildThreeViewPosePrompt(
      "银发女骑士，深蓝披风，金色肩甲，左眼有星形疤痕",
      "战斗姿态",
    );
    expect(prompt).toContain("只取一个身位");
    expect(prompt).toContain("同一角色身份");
    expect(prompt).toContain("配色");
    expect(prompt).toContain("银发女骑士");
    expect(prompt).toContain("战斗姿态");
    expect(prompt).toContain("不得出现并排多身位");
  });

  it("does not treat a short in-scene character description as a reusable asset prompt", () => {
    expect(
      promptLooksPolished(
        "character",
        "冰冷女声的AI系统，蓝色全息眼在监控中心屏幕中央睁开，瞳孔收缩锁定目标。",
      ),
    ).toBe(false);
    expect(
      promptLooksPolished(
        "character",
        "女性角色四视图设定图，90s anime style，character design sheet，character turnaround，正视图+侧视图+后视图，图中不要有任何文字",
      ),
    ).toBe(true);
  });

  it("compileAssetImagePrompt forces the design-sheet structure while preserving the source text", () => {
    // 用户实际遇到的失败：场景里的一句薄描写必须被套进强制结构模板，不能原样当成设定提示词存下来。
    const prompt = compileAssetImagePrompt(
      "character",
      "female, ancient Chinese attire, elegant and calm demeanor, carrying a wooden tray",
    );
    expect(promptLooksPolished("character", prompt)).toBe(true);
    expect(prompt).toContain("character design sheet");
    expect(prompt).toContain("front view");
    expect(prompt).toContain("图中不要有任何文字");
    // 源描述在强制模板内部保留下来。
    expect(prompt).toContain("ancient Chinese attire");
  });

  it("compileAssetImagePrompt encodes the scene and prop hard mandates", () => {
    const scene = compileAssetImagePrompt("scene", "a rainy alley");
    expect(promptLooksPolished("scene", scene)).toBe(true);
    expect(scene).toContain("foreground midground background depth");

    const prop = compileAssetImagePrompt("prop", "a brass key");
    expect(promptLooksPolished("prop", prop)).toBe(true);
    expect(prop).toContain("no characters, no hands");
  });

  it("isArtManualAssetType narrows only image asset types", () => {
    expect(isArtManualAssetType("character")).toBe(true);
    expect(isArtManualAssetType("scene")).toBe(true);
    expect(isArtManualAssetType("prop")).toBe(true);
    expect(isArtManualAssetType("clip")).toBe(false);
    expect(isArtManualAssetType("audio")).toBe(false);
  });
});
