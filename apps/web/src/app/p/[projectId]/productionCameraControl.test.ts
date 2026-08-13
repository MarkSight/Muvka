import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("production camera-control assembly", () => {
  it("wires every camera and candidate-backfill entry to project-scoped mutations", () => {
    const text = readFileSync(
      fileURLToPath(new URL("./production/page.tsx", import.meta.url)),
      "utf8",
    );
    for (const component of [
      "CameraPresetControl",
      "MotionRegionBrush",
      "KeyframeEditor",
      "CandidateBackfillPicker",
      "LipsyncEntry",
      "ShotAudioPanel",
      "ContinueFromEndEntry",
      "RoughCutPreviewPanel",
      "SafeZoneOverlay",
    ]) {
      expect(text).toContain(component);
    }
    expect(text).toContain("/keyframes");
    expect(text).toContain("/candidates/backfill");
    expect(text).toContain("lipsync");
  });
});
