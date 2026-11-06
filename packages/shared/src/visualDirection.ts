/**
 * 视角与光影参数：只放 schema 与预设，提示词投影在服务端（词表是宿主代码，保证同参数同文本）。
 */
import { z } from "zod";

/** 镜头视角：方位角、俯仰角取 15° 的倍数，减少无意义的近似取值。 */
export const ViewAngleSpecSchema = z
  .object({
    version: z.literal(1),
    /** 镜头绕主体的水平角，单位度：0 正面，90 主体右侧面，±180 背面，-90 左侧面。 */
    azimuthDeg: z
      .number()
      .int()
      .min(-180)
      .max(180)
      .refine((value) => value % 15 === 0, "azimuth_not_multiple_of_15"),
    /** 俯仰角，单位度：0 平视，正值俯拍，负值仰拍。 */
    elevationDeg: z
      .number()
      .int()
      .min(-60)
      .max(60)
      .refine((value) => value % 15 === 0, "elevation_not_multiple_of_15"),
    shotSize: z.enum(["extreme_close_up", "close_up", "medium", "full", "wide"]),
    /** 等效焦距，单位 mm。 */
    lensMm: z.union([z.literal(24), z.literal(35), z.literal(50), z.literal(85), z.literal(135)]),
  })
  .strict();

/** 视角规格的推断类型。 */
export type ViewAngleSpec = z.infer<typeof ViewAngleSpecSchema>;

/** 光影预设名；`custom` 表示用户手调，不对应固定字段。 */
export const LightingPresetSchema = z.enum([
  "custom",
  "soft_daylight",
  "golden_hour",
  "overcast",
  "night_moonlight",
  "neon_night",
  "candlelight",
  "studio_three_point",
  "rembrandt",
  "silhouette_backlight",
]);

/** 光影预设名类型。 */
export type LightingPreset = z.infer<typeof LightingPresetSchema>;

/** 光影参数：投影只读字段，`preset` 仅作标签。 */
export const LightingSpecSchema = z
  .object({
    version: z.literal(1),
    preset: LightingPresetSchema,
    key: z
      .object({
        /** 主光方向，相对镜头。 */
        direction: z.enum([
          "front",
          "front_left",
          "left",
          "back_left",
          "back",
          "back_right",
          "right",
          "front_right",
          "top",
        ]),
        height: z.enum(["low", "eye", "high"]),
        quality: z.enum(["soft", "medium", "hard"]),
      })
      .strict(),
    rim: z
      .object({
        side: z.enum(["left", "right", "both"]),
        strength: z.enum(["subtle", "strong"]),
      })
      .strict()
      .nullable(),
    /** 色温，单位 K。 */
    colorTempK: z.union([
      z.literal(2700),
      z.literal(3200),
      z.literal(4300),
      z.literal(5600),
      z.literal(6500),
      z.literal(8000),
    ]),
    contrast: z.enum(["low", "medium", "high"]),
  })
  .strict();

/** 光影参数的推断类型。 */
export type LightingSpec = z.infer<typeof LightingSpecSchema>;

/** 预设 = 一组完整字段；选预设只是填表。 */
export const LIGHTING_PRESETS: Record<
  Exclude<LightingPreset, "custom">,
  Omit<LightingSpec, "preset" | "version">
> = {
  soft_daylight: {
    key: { direction: "front_left", height: "high", quality: "soft" },
    rim: null,
    colorTempK: 5600,
    contrast: "low",
  },
  golden_hour: {
    key: { direction: "back_right", height: "low", quality: "medium" },
    rim: { side: "right", strength: "subtle" },
    colorTempK: 3200,
    contrast: "medium",
  },
  overcast: {
    key: { direction: "top", height: "high", quality: "soft" },
    rim: null,
    colorTempK: 6500,
    contrast: "low",
  },
  night_moonlight: {
    key: { direction: "back_left", height: "high", quality: "medium" },
    rim: { side: "left", strength: "subtle" },
    colorTempK: 8000,
    contrast: "high",
  },
  neon_night: {
    key: { direction: "left", height: "eye", quality: "hard" },
    rim: { side: "both", strength: "strong" },
    colorTempK: 4300,
    contrast: "high",
  },
  candlelight: {
    key: { direction: "front_right", height: "low", quality: "soft" },
    rim: null,
    colorTempK: 2700,
    contrast: "medium",
  },
  studio_three_point: {
    key: { direction: "front_left", height: "high", quality: "medium" },
    rim: { side: "right", strength: "subtle" },
    colorTempK: 5600,
    contrast: "medium",
  },
  rembrandt: {
    key: { direction: "front_left", height: "high", quality: "hard" },
    rim: null,
    colorTempK: 4300,
    contrast: "high",
  },
  silhouette_backlight: {
    key: { direction: "back", height: "eye", quality: "hard" },
    rim: { side: "both", strength: "strong" },
    colorTempK: 5600,
    contrast: "high",
  },
};
