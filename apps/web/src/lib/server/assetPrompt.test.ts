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
  characterSheetAnchors,
  characterSheetStandard,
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

// 取自真实项目的程叙：描述与 bio 都没写族裔，只有 visualSpec 里有「东亚男性」；旧提示词丢了它，
// 生成出白人面孔（样片 n=163）。
const chengXu = {
  visualSpec: {
    immutableTraits: ["擅长谈判", "东亚男性", "34岁男性", "背头短发", "40岁左右"],
    defaultCostume: ["深灰色西装", "深灰色西装", "丝绸领带", "皮鞋", "手表"],
  },
};

describe("角色设定板标准（D-311）", () => {
  it("B-311-ethnicity：锚点取自 visualSpec，不再丢族裔 / 年龄 / 性别 / 发型 / 服装", () => {
    expect(characterSheetAnchors({ structured: chengXu })).toEqual({
      ethnicity: "东亚男性",
      age: "34岁",
      gender: "男",
      hair: "背头短发",
      outfit: "深灰色西装、丝绸领带、皮鞋",
    });
  });

  it("bio 的年龄与性别优先于 visualSpec；没有族裔时用调用方给的默认族裔", () => {
    const anchors = characterSheetAnchors({
      structured: { visualSpec: { immutableTraits: [], defaultCostume: [] } },
      bio: { age: "29", gender: "女" },
      defaultEthnicity: "中国人（东亚面孔）",
    });
    expect(anchors).toEqual({ ethnicity: "中国人（东亚面孔）", age: "29岁", gender: "女" });
  });

  it("没有 structured 也不抛错", () => {
    expect(characterSheetAnchors({ structured: null })).toEqual({});
  });

  it("标准文本：单人、白底、面部特写 + 三视图、锚点原样带入，缺的锚点写明不得自编", () => {
    const text = characterSheetStandard(characterSheetAnchors({ structured: chengXu }));
    expect(text).toContain("东亚男性");
    expect(text).toContain("34岁");
    expect(text).toContain("深灰色西装");
    expect(text).toMatch(/单人/);
    expect(text).toMatch(/纯白底/);
    expect(text).toMatch(/面部特写/);
    expect(text).toMatch(/正面.*侧面.*背面/);
    expect(characterSheetStandard({})).toMatch(/族裔.*未给出/);
  });

  it("兜底骨架同样是单人白底，且保留面部特写 + 三视图版式", () => {
    const sheet = compileAssetImagePrompt("character", "34-year-old man");
    expect(sheet).toContain("plain solid white background");
    expect(sheet).toContain("single character only");
    expect(sheet).toContain("portrait close-up + front view + side view + back view");
    expect(sheet).not.toContain("neutral clean background");
  });
});
