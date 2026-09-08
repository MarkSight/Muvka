import { describe, expect, it } from "vitest";
import { compileAssetImagePrompt, promptLooksPolished } from "./assetPrompt";
import { planMaterials } from "./productionMaterialPlanner";

function plannerInput(overrides?: Record<string, unknown>) {
  return {
    slice: { anchorIds: ["ast_hero"], goal: "主角在城市夜景中奔跑", contextNotes: "" },
    anchors: [
      {
        assetId: "ast_hero",
        projectId: "prj_1",
        kind: "identity" as const,
        contentHash: "sha256_hero",
        revision: 2,
      },
    ],
    capabilities: { imageModelAvailable: true, videoModes: ["text", "first", "reference"] },
    ...overrides,
  };
}

describe("production material planner", () => {
  it("reuses verified assets and generates nothing equivalent", () => {
    const result = planMaterials(plannerInput());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.requirements).toHaveLength(1);
    expect(result.value.requirements[0]).toMatchObject({
      status: "reuse",
      contentHash: "sha256_hero",
    });
    expect(result.value.zeroImageModelPath).toBe(true);
  });

  it("generates only the actually-needed missing subject — no mandatory three-view sheet", () => {
    const result = planMaterials(
      plannerInput({
        anchors: [
          {
            assetId: "ast_hero",
            projectId: "prj_1",
            kind: "identity",
            contentHash: null,
            revision: null,
          },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const generated = result.value.requirements.filter(
      (requirement) => requirement.status === "generate",
    );
    expect(generated).toHaveLength(1);
    expect(generated[0]?.posePrompt).toBeUndefined();
  });

  it("prepares turnaround poses only when explicitly requested", () => {
    const result = planMaterials(
      plannerInput({
        anchors: [
          {
            assetId: "ast_hero",
            projectId: "prj_1",
            kind: "identity",
            contentHash: null,
            revision: null,
          },
        ],
        requestedPoses: ["正面全身"],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const poses = result.value.requirements.filter((requirement) => requirement.posePrompt);
    expect(poses).toHaveLength(1);
    expect(poses[0]?.posePrompt).toContain("正面全身");
  });

  it("offers the zero-image-model text-to-video path and never treats it as a verified anchor", () => {
    const result = planMaterials(
      plannerInput({
        anchors: [
          {
            assetId: "ast_hero",
            projectId: "prj_1",
            kind: "identity",
            contentHash: null,
            revision: null,
          },
        ],
        capabilities: { imageModelAvailable: false, videoModes: ["text"] },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.zeroImageModelPath).toBe(true);
    expect(result.value.requirements[0]).toMatchObject({ status: "text_fallback" });
    expect(result.value.requirements[0]?.reason).toContain("not a verified anchor");
  });

  it("returns a concrete gap when real product appearance is missing instead of inventing it", () => {
    const result = planMaterials(
      plannerInput({
        slice: { anchorIds: ["ast_bottle"], goal: "保温杯特写", contextNotes: "" },
        anchors: [
          {
            assetId: "ast_bottle",
            projectId: "prj_1",
            kind: "identity",
            contentHash: null,
            revision: null,
          },
        ],
        requiresRealEvidence: true,
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.requirements[0]).toMatchObject({ status: "gap" });
    expect(result.value.requirements[0]?.reason).toContain("trusted media");
  });

  it("fails a requested pose without an identity anchor", () => {
    const result = planMaterials(
      plannerInput({
        anchors: [{ assetId: "ast_style", projectId: "prj_1", kind: "style", contentHash: null }],
        requestedPoses: ["正面全身"],
      }),
    );
    expect(result).toMatchObject({ ok: false, code: "reference_unavailable" });
  });
});

describe("asset prompt sheet modes", () => {
  it("keeps the legacy sheet compiler as the default", () => {
    const sheet = compileAssetImagePrompt("character", "红色斗篷少女");
    expect(sheet).toContain("character turnaround");
    expect(promptLooksPolished("character", sheet)).toBe(true);
  });

  it("compiles single-pose prompts for need-based generation", () => {
    const single = compileAssetImagePrompt("character", "红色斗篷少女", { sheet: false });
    expect(single).toContain("one pose");
    expect(single).not.toContain("turnaround");
    // single-pose prompts pass the relaxed gate but not the legacy sheet gate
    expect(promptLooksPolished("character", single, { requireSheet: false })).toBe(true);
    expect(promptLooksPolished("character", single)).toBe(false);
  });
});
