import type { StoryboardBlocking } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { mergeCameraDirectives, projectBlockingToPromptText } from "./promptBlockingProjection";

/** 相机夹具：舞台坐标单位为米（原点在舞台中心），`facingDeg` 单位为度。 */
const camera = {
  x: 0,
  y: 0,
  heightM: 1.5,
  facingDeg: 0,
  shotSize: "medium" as const,
  endPose: null,
};

const populated: StoryboardBlocking = {
  version: 1,
  stage: { widthM: 10, depthM: 8 },
  actors: [{ id: "a1", assetId: "asset-1", label: "旁白者", x: 1, y: 2, facingDeg: 90 }],
  camera,
};

describe("projectBlockingToPromptText (A-2)", () => {
  it("A-D1: empty blocking projects to an empty string", () => {
    expect(projectBlockingToPromptText({}, "static", "medium")).toBe("");
  });

  it("D-005: is deterministic — identical input produces byte-identical output twice", () => {
    const first = projectBlockingToPromptText(populated, "pan_left", "high");
    const second = projectBlockingToPromptText(populated, "pan_left", "high");
    expect(first).toBe(second);
    expect(first.length).toBeGreaterThan(0);
  });

  it("D-007: an actor referencing a deleted asset degrades to its plain-text label without throwing", () => {
    // 模拟素材已被删除：解析器返回 undefined
    const resolveAssetLabel = () => undefined;
    expect(() =>
      projectBlockingToPromptText(populated, "static", "medium", { resolveAssetLabel }),
    ).not.toThrow();
    const text = projectBlockingToPromptText(populated, "static", "medium", { resolveAssetLabel });
    expect(text).toContain("旁白者");
  });

  it("resolves the actor's live asset label when the resolver provides one", () => {
    const text = projectBlockingToPromptText(populated, "static", "medium", {
      resolveAssetLabel: () => "小明",
    });
    expect(text).toContain("小明");
    expect(text).not.toContain("旁白者");
  });
});

describe("mergeCameraDirectives (A-D5/A-D6)", () => {
  it("A-D5: non-static movement + declared end pose coexist (position then movement), no conflict", () => {
    const moving = { ...camera, endPose: { x: 5, y: 5, heightM: 2, facingDeg: 180 } };
    const result = mergeCameraDirectives(moving, "pan_left", "medium");
    expect(result.conflict).toBe(false);
    expect(result.text).toContain("移动至");
    expect(result.text).toContain("左摇");
  });

  it("A-D6: cameraMovement === 'static' ignores the declared end pose and flags a conflict", () => {
    const moving = { ...camera, endPose: { x: 5, y: 5, heightM: 2, facingDeg: 180 } };
    const result = mergeCameraDirectives(moving, "static", "medium");
    expect(result.conflict).toBe(true);
    expect(result.text).not.toContain("移动至");
  });

  it("never mutates the camera input across repeated calls", () => {
    const moving = { ...camera, endPose: { x: 5, y: 5, heightM: 2, facingDeg: 180 } };
    const snapshot = JSON.stringify(moving);
    mergeCameraDirectives(moving, "static", "medium");
    mergeCameraDirectives(moving, "pan_left", "high");
    expect(JSON.stringify(moving)).toBe(snapshot);
  });

  it("no declared end pose: describes a fixed camera regardless of cameraMovement, no conflict", () => {
    const result = mergeCameraDirectives(camera, "orbit", "low");
    expect(result.conflict).toBe(false);
    expect(result.text).toContain("固定于");
  });
});
