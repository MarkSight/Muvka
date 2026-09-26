import { describe, expect, it } from "vitest";
import {
  adSeriesPlan,
  comicDramaPlan,
  gamePromoPlan,
} from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import { type GenerateImagePlanInput, generateImagePlan } from "./productionImagePlan.js";

/**
 * `productionImagePlan` 的用例：按能力档案与计划锚点生成图片计划（F-03）。
 *
 * 覆盖三块：能力范围决定分组计划里的画幅与分辨率；风格隔离（卡通风格不得继承写实素材，
 * 写实风格才带上 photorealistic）；2D / 3D / 写实三种画风的识别。
 * 夹具取自 `packages/shared` 的 `creativePlanFixtures`：`comicDramaPlan` 默认给 16:9、
 * 1920x1080 和 `grp_1`，后三个用例改用 `gamePromoPlan` / `adSeriesPlan` 换画风输入。
 * 能力档案是本地造的 `profile_test_1`（同时给 16:9 与 9:16），所以断言里出现这两种画幅都算合法取值。
 */

function makeCapabilityProfile() {
  return {
    profileId: "profile_test_1",
    profileVersion: 1,
    provider: "test_provider",
    service: "test_service",
    modelId: "test_model",
    modes: ["text", "reference", "first", "edit"] as (
      | "text"
      | "reference"
      | "first"
      | "edit"
      | "last"
      | "first_last"
      | "extend"
    )[],
    promptStage: "creative_instruction" as const,
    constraints: {
      minDurationMs: 1000,
      maxDurationMs: 30000,
      maxImages: 10,
      maxVideos: 5,
      maxAudios: 0,
      maxTotalReferences: 20,
      audio: "none" as const,
      resolutions: ["1920x1080", "1080x1920"],
      aspectRatios: ["16:9", "9:16"],
    },
    exclusiveModePairs: [],
    accountEnabled: true,
    health: { status: "healthy" as const, checkedAtMs: Date.now() },
  };
}

function generateInput(
  plan: Record<string, unknown>,
  overrides?: Partial<GenerateImagePlanInput>,
): GenerateImagePlanInput {
  return {
    plan: plan as GenerateImagePlanInput["plan"],
    profile: makeCapabilityProfile(),
    styleHints: [],
    ...overrides,
  };
}

describe("productionImagePlan", () => {
  describe("generateImagePlan", () => {
    it("generates image plans for each group using capabilities and plan anchors", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["realistic"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.groups).toHaveLength(1);
      const group = result.value.groups[0]!;
      expect(group.groupId).toBe("grp_1");
      expect(group.artStyle).toBe("realistic");
      expect(group.aspectRatio).toBeTruthy();
      expect(group.resolution).toBeTruthy();
    });

    it("detects 2D art style from style hints", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["2d", "anime"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.artStyle).toBe("2d");
      expect(group.photorealistic).toBe(false);
      expect(group.stylePrompt).not.toMatch(/photorealistic/i);
    });

    it("detects 3D art style from style hints", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["3d", "cgi"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.groups[0]!.artStyle).toBe("3d");
    });

    it("defaults to realistic style when no hints are provided", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.artStyle).toBe("realistic");
      expect(group.photorealistic).toBe(true);
    });

    it("includes identity requirement when group has identity anchors and is not text mode", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["realistic"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const grp = result.value.groups[0]!;
      expect(grp.requiresIdentity).toBe(true);
    });

    it("does not require identity anchors for text-mode groups", () => {
      const plan = comicDramaPlan({
        groups: [
          {
            id: "grp_text",
            shotIds: ["shot_1"],
            mode: "text",
            targetDurationMs: 4000,
            anchorIds: ["anc_face_1"],
          },
        ],
      });
      const result = generateImagePlan(generateInput(plan, { styleHints: ["realistic"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.groups[0]!.requiresIdentity).toBe(false);
    });

    it("returns error when plan has no generation groups", () => {
      const plan = comicDramaPlan({ groups: [] });
      const result = generateImagePlan(generateInput(plan));
      expect(result).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
    });
  });

  describe("cartoon style isolation", () => {
    it("does not inherit photorealistic materials when style is 2D cartoon", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["cartoon", "2d"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.artStyle).toBe("2d");
      expect(group.photorealistic).toBe(false);
      expect(group.stylePrompt).not.toMatch(/photorealistic/i);
      expect(group.stylePrompt).toContain("2d");
    });

    it("keeps photorealistic materials when style is realistic", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["photorealistic"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.artStyle).toBe("realistic");
      expect(group.photorealistic).toBe(true);
      expect(group.stylePrompt).toContain("photorealistic");
    });
  });

  describe("art style variations", () => {
    it("generates appropriate plan for 2D anime style", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["2d", "anime"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.artStyle).toBe("2d");
      expect(group.photorealistic).toBe(false);
    });

    it("generates appropriate plan for 3D CGI style", () => {
      const plan = gamePromoPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["3d", "cgi"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.groups[0]!.artStyle).toBe("3d");
    });

    it("generates appropriate plan for realistic/live-action style", () => {
      const plan = adSeriesPlan();
      const result = generateImagePlan(
        generateInput(plan, { styleHints: ["realistic", "live-action"] }),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.artStyle).toBe("realistic");
      expect(group.photorealistic).toBe(true);
    });
  });

  describe("aspect ratio and resolution", () => {
    it("derives aspect ratio from the main deliverable", () => {
      const plan = comicDramaPlan();
      const result = generateImagePlan(generateInput(plan, { styleHints: ["realistic"] }));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const group = result.value.groups[0]!;
      expect(group.aspectRatio).toBe("16:9");
      expect(group.resolution).toBe("1920x1080");
    });
  });
});
