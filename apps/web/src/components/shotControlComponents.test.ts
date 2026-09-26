/**
 * 摄制控件（相机预设、运动区域、关键帧、候选回填、口型同步、走位编排）的接线 tripwire。
 *
 * 为什么用源码断言而不是运行时断言：守护的是各控件内部的判定式与文案字典键——景别选项是否走
 * `shotSize_*` 字典键、运动区域是否封顶 5 个、关键帧数量范围是否是 2～10。这些藏在组件的条件分支里，
 * 运行时验证得把每个控件连同它的查询、i18n、媒体数据一起渲染出来；源码断言能直接指出「哪一行判断没了」。
 *
 * 守护的契约：相机预设枚举与强度标签前缀；运动区域上限 5 与三个轴
 * （`horizontal`、`vertical`、`proximity`）；关键帧数量范围与 provider 能力提示；
 * 候选回填不触发计算且跨轨；口型同步的四项前置条件；景别文案必须走 `shotSize_*` 字典键
 * （2026-09-05 治理，见 docs/fixlog/20260905-操作界面配置控件喧宾夺主与消息折叠治理.md）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** 读与本文件同目录的控件源码文本。 */
function source(name: string) {
  return readFileSync(join(__dirname, name), "utf8");
}

describe("shot control components", () => {
  it("offers the complete camera preset and intensity controls", () => {
    const text = source("CameraPresetControl.tsx");
    for (const preset of [
      "static",
      "pan_left",
      "pan_right",
      "tilt_up",
      "tilt_down",
      "push_in",
      "pull_out",
      "tracking",
      "handheld",
      "crane",
      "orbit",
      "zoom_in",
      "zoom_out",
    ]) {
      expect(text).toContain(`"${preset}"`);
    }
    expect(text).toContain("cameraIntensity_");
  });

  it("limits motion regions to five and exposes the three signed axes", () => {
    const text = source("MotionRegionBrush.tsx");
    expect(text).toContain("maxRegions = 5");
    expect(text).toContain('"horizontal", "vertical", "proximity"');
    expect(text).toContain("regions.length >= maxRegions");
  });

  it("enforces the multi-keyframe editor range and provider capability warning", () => {
    const text = source("KeyframeEditor.tsx");
    expect(text).toContain("keyframes.length < 2 || keyframes.length > 10");
    expect(text).toContain("holdSec");
    expect(text).toContain("segmentNote");
    expect(text).toContain("modelDoesNotSupportKeyframes");
  });

  it("keeps candidate backfill compute-free and cross-track", () => {
    const text = source("CandidateBackfillPicker.tsx");
    expect(text).toContain("candidate.trackId !== currentTrackId");
    expect(text).toContain('candidate.state === "succeeded"');
    expect(text).toContain("backfillNoCompute");
  });

  it("gates lipsync on character, model, audio and selected video", () => {
    const text = source("LipsyncEntry.tsx");
    expect(text).toContain('characterAssetTypes.includes("character")');
    expect(text).toContain("availableLipsyncModels.length === 0");
    expect(text).toContain("audioAssetId");
    expect(text).toContain("selectedCandidateId");
  });

  it("labels blocking shot sizes through the dictionary, not raw enums（2026-09-05 治理）", () => {
    // 修复前：走位编排的景别下拉直接渲染原始枚举（`extreme_wide` 等），
    // 与同卡片分镜表的本地化标签不一致。锁定：选项文案必须走 `shotSize_*` 字典键。
    const text = source("BlockingEditor.tsx");
    expect(text).toContain("t[`shotSize_${size}` as keyof typeof t] ?? size");
    expect(text).not.toContain(">{size}</");
  });
});
