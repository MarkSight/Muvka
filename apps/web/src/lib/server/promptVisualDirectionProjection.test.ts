/**
 * 视角与光影确定性投影（D-712）的用例：全部取值有两语言词条、同参数同文本、预设标签不参与投影。
 * 纯函数测试，不碰库与模型。
 */
import {
  LIGHTING_PRESETS,
  type LightingSpec,
  LightingSpecSchema,
  type ViewAngleSpec,
  ViewAngleSpecSchema,
} from "@muvka/shared";
import { describe, expect, it } from "vitest";
import {
  projectLightingToPromptText,
  projectViewAngleToPromptText,
} from "./promptVisualDirectionProjection";

const baseView: ViewAngleSpec = {
  version: 1,
  azimuthDeg: 0,
  elevationDeg: 0,
  shotSize: "medium",
  lensMm: 50,
};

const AZIMUTHS = Array.from({ length: 25 }, (_, index) => -180 + index * 15);
const ELEVATIONS = Array.from({ length: 9 }, (_, index) => -60 + index * 15);

describe("projectViewAngleToPromptText", () => {
  it.each(["en", "zh"] as const)("every azimuth and elevation has a %s phrase", (lang) => {
    const seen = new Set<string>();
    for (const azimuthDeg of AZIMUTHS) {
      const text = projectViewAngleToPromptText({ ...baseView, azimuthDeg }, lang);
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toContain("undefined");
      seen.add(text);
    }
    // 正负 180 度都是正背面，措辞相同，其余取值各不相同。
    expect(seen.size).toBe(AZIMUTHS.length - 1);
    const elevations = new Set(
      ELEVATIONS.map((elevationDeg) =>
        projectViewAngleToPromptText({ ...baseView, elevationDeg }, lang),
      ),
    );
    expect(elevations.size).toBe(ELEVATIONS.length);
  });

  it("is deterministic and anchors the documented examples", () => {
    expect(projectViewAngleToPromptText(baseView, "en")).toBe(
      projectViewAngleToPromptText({ ...baseView }, "en"),
    );
    expect(projectViewAngleToPromptText(baseView, "en")).toContain("front view");
    expect(projectViewAngleToPromptText(baseView, "zh")).toContain("正面");
    expect(projectViewAngleToPromptText({ ...baseView, azimuthDeg: 45 }, "en")).toContain(
      "three-quarter view from the subject's right",
    );
    expect(projectViewAngleToPromptText({ ...baseView, azimuthDeg: 45 }, "zh")).toContain(
      "主体右前四分之三侧",
    );
    expect(projectViewAngleToPromptText({ ...baseView, azimuthDeg: -90 }, "en")).toContain("left");
    expect(projectViewAngleToPromptText({ ...baseView, azimuthDeg: 180 }, "en")).toContain("back");
  });

  it("projects shot size and lens", () => {
    const text = projectViewAngleToPromptText(
      { ...baseView, shotSize: "extreme_close_up", lensMm: 135 },
      "en",
    );
    expect(text).toContain("extreme close-up");
    expect(text).toContain("135mm");
  });

  it("the schema rejects angles that are not multiples of 15", () => {
    expect(ViewAngleSpecSchema.safeParse({ ...baseView, azimuthDeg: 20 }).success).toBe(false);
    expect(ViewAngleSpecSchema.safeParse({ ...baseView, elevationDeg: 10 }).success).toBe(false);
    expect(ViewAngleSpecSchema.safeParse({ ...baseView, azimuthDeg: 45 }).success).toBe(true);
  });
});

const baseLighting: LightingSpec = {
  version: 1,
  preset: "custom",
  key: { direction: "front_left", height: "high", quality: "soft" },
  rim: null,
  colorTempK: 5600,
  contrast: "low",
};

describe("projectLightingToPromptText", () => {
  it.each(["en", "zh"] as const)("covers every key direction, height and quality in %s", (lang) => {
    const directions = LightingSpecSchema.shape.key.shape.direction.options;
    const texts = new Set(
      directions.map((direction) =>
        projectLightingToPromptText(
          { ...baseLighting, key: { ...baseLighting.key, direction } },
          lang,
        ),
      ),
    );
    expect(texts.size).toBe(directions.length);
    for (const height of ["low", "eye", "high"] as const) {
      expect(
        projectLightingToPromptText(
          { ...baseLighting, key: { ...baseLighting.key, height } },
          lang,
        ),
      ).not.toContain("undefined");
    }
    for (const colorTempK of [2700, 3200, 4300, 5600, 6500, 8000] as const) {
      expect(projectLightingToPromptText({ ...baseLighting, colorTempK }, lang)).toContain(
        `${colorTempK}K`,
      );
    }
  });

  it("same fields with a different preset label produce the same text", () => {
    for (const [preset, fields] of Object.entries(LIGHTING_PRESETS)) {
      const labelled = { version: 1, preset, ...fields } as LightingSpec;
      const custom = { ...labelled, preset: "custom" } as LightingSpec;
      expect(projectLightingToPromptText(labelled, "en")).toBe(
        projectLightingToPromptText(custom, "en"),
      );
      expect(projectLightingToPromptText(labelled, "zh")).toBe(
        projectLightingToPromptText(custom, "zh"),
      );
    }
  });

  it("mentions the rim light only when present", () => {
    expect(projectLightingToPromptText(baseLighting, "en")).not.toContain("rim");
    const withRim = {
      ...baseLighting,
      rim: { side: "both", strength: "strong" },
    } as LightingSpec;
    expect(projectLightingToPromptText(withRim, "en")).toContain("rim light");
    expect(projectLightingToPromptText(withRim, "zh")).toContain("轮廓光");
  });
});
