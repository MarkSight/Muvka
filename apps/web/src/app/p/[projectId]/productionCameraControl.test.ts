import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("production camera-control assembly", () => {
  it("wires every operable camera/config entry to project-scoped mutations", () => {
    const text = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    // 2026-09-05 治理:四个在该页面状态下永远不可用的占位控件
    // (ShotAudioPanel/ContinueFromEndEntry/RoughCutPreviewPanel/SafeZoneOverlay)
    // 不再渲染;可操作的配置编辑器收进 CollapsibleConfigSection,默认收起。
    for (const component of [
      "CameraPresetControl",
      "MotionRegionBrush",
      "KeyframeEditor",
      "CandidateBackfillPicker",
      "LipsyncEntry",
      "BlockingEditor",
      "CollapsibleConfigSection",
    ]) {
      expect(text).toContain(component);
    }
    for (const placeholder of [
      "ShotAudioPanel",
      "ContinueFromEndEntry",
      "RoughCutPreviewPanel",
      "SafeZoneOverlay",
    ]) {
      expect(text).not.toContain(placeholder);
    }
    expect(text).toContain("/keyframes");
    expect(text).toContain("/candidates/backfill");
    expect(text).toContain("lipsync");
    // Lipsync 音频选择必须接真实状态,不允许回到 no-op 死控件。
    expect(text).toContain("lipsyncAudioByTrack");
    expect(text).not.toContain("audioAssetId={null}");
    expect(text).not.toContain("onAudioChange={() => undefined}");
  });

  it("keeps advanced config collapsed by default behind the shared section", () => {
    const text = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    expect(text).toContain("const [open, setOpen] = useState(false);");
    expect(text).toContain("aria-expanded={open}");
    expect(text).toContain("trackAdvancedConfiguredCount");
  });
});
