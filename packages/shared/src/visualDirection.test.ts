import { describe, expect, it } from "vitest";
import { LIGHTING_PRESETS, LightingSpecSchema, ViewAngleSpecSchema } from "./visualDirection.js";

const view = { version: 1, azimuthDeg: 45, elevationDeg: 15, shotSize: "medium", lensMm: 50 };

describe("ViewAngleSpecSchema", () => {
  it("接受 15° 倍数的方位与俯仰", () => {
    expect(ViewAngleSpecSchema.safeParse(view).success).toBe(true);
    expect(
      ViewAngleSpecSchema.safeParse({ ...view, azimuthDeg: -180, elevationDeg: -60 }).success,
    ).toBe(true);
  });

  it("拒绝非 15° 倍数、越界、非法镜头与多余字段", () => {
    for (const patch of [
      { azimuthDeg: 40 },
      { azimuthDeg: 195 },
      { elevationDeg: 10 },
      { elevationDeg: 75 },
      { lensMm: 40 },
      { shotSize: "macro" },
      { extra: true },
    ]) {
      expect(
        ViewAngleSpecSchema.safeParse({ ...view, ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    }
  });
});

describe("LightingSpecSchema 与预设", () => {
  it("每个非 custom 预设加上 preset 与 version 都是合法光影参数", () => {
    for (const [preset, fields] of Object.entries(LIGHTING_PRESETS)) {
      const parsed = LightingSpecSchema.safeParse({ version: 1, preset, ...fields });
      expect(parsed.success, preset).toBe(true);
    }
  });

  it("拒绝非法色温与未知方向", () => {
    const base = { version: 1, preset: "custom", ...LIGHTING_PRESETS.soft_daylight };
    expect(LightingSpecSchema.safeParse({ ...base, colorTempK: 4000 }).success).toBe(false);
    expect(
      LightingSpecSchema.safeParse({ ...base, key: { ...base.key, direction: "below" } }).success,
    ).toBe(false);
  });
});
