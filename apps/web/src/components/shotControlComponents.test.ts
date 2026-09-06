import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function source(name: string) {
  return readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8");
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

  it("keeps audio roles explicit and leaves unsupported TTS disabled", () => {
    const text = source("ShotAudioPanel.tsx");
    expect(text).toContain("characterBindings");
    expect(text).toContain("bgm");
    expect(text).toContain("sfx");
    expect(text).toContain("ttsProviderAvailable");
  });

  it("bounds continue-from-end duration and has explicit availability states", () => {
    const text = source("ContinueFromEndEntry.tsx");
    expect(text).toContain("min={1}");
    expect(text).toContain("max={6}");
    expect(text).toContain("continuityAvailable");
  });

  it("exposes rough-cut processing and failure states", () => {
    const text = source("RoughCutPreviewPanel.tsx");
    expect(text).toContain('"processing"');
    expect(text).toContain('"failed"');
    expect(text).toContain("previewUrl");
  });

  it("renders a non-persistent safe-zone overlay", () => {
    const text = source("SafeZoneOverlay.tsx");
    expect(text).toContain("safeZoneEnabled");
    expect(text).toContain("pointer-events-none");
    expect(text).not.toContain("fetch(");
  });

  it("labels blocking shot sizes through the dictionary, not raw enums（2026-09-05 治理）", () => {
    // 修复前:走位编排的景别下拉直接渲染原始枚举(extreme_wide 等),与同卡
    // 分镜表的本地化标签不一致。锁定:选项文案必须走 shotSize_* 字典键。
    const text = source("BlockingEditor.tsx");
    expect(text).toContain("t[`shotSize_${size}` as keyof typeof t] ?? size");
    expect(text).not.toContain(">{size}</");
  });
});
