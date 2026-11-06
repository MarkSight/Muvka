/**
 * 精修受理请求的 schema 与上限常量（D-706）。只放声明，不含 IO；路由与 worker 共用同一份常量。
 * 标「自评」的数值是本期工程判断，不是外部规范。
 */
import { LightingSpecSchema } from "@muvka/shared";
import { z } from "zod";

/** 精修上传（蒙版 / 标记层）的请求体上限，单位 bytes（32 MiB，与 `API_MUTATION_MAX_BYTES` 同值）。 */
export const REFINE_UPLOAD_MAX_BYTES = 32 * 1024 * 1024;

/**
 * 精修来源图像素上限，单位像素（4096 × 4096 = 16,777,216）。
 * 依据（自评）：蒙版合成同时持有原图、生成图、输出三张 rgb24 缓冲，该尺寸下进程内峰值约 150 MB；
 * 超限明确报错 `refine_source_too_large`，不静默缩小。
 */
export const REFINE_MAX_PIXELS = 4096 * 4096;

/**
 * 生成结果与原图宽高比允许的相对偏差（2%，自评）。超出判 `refine_result_geometry_mismatch`，
 * 不拉伸变形；与成片母版的画幅容差 `TRACK_MASTER_ASPECT_TOLERANCE` 同值，避免两处各定一套。
 */
export const REFINE_GEOMETRY_TOLERANCE = 0.02;

const model = z.string().nullable().default(null);

/** 受理请求的 `spec` 字段；严格对象，跨模式字段一律拒绝。 */
export const RefineSpecSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("inpaint"),
      prompt: z.string().trim().min(1).max(2000),
      featherPx: z.number().int().min(0).max(32).default(4),
      model,
    })
    .strict(),
  z
    .object({
      mode: z.literal("mark_edit"),
      instruction: z.string().trim().min(1).max(2000),
      model,
    })
    .strict(),
  z
    .object({
      mode: z.literal("view_relight"),
      lighting: LightingSpecSchema,
      model,
    })
    .strict(),
]);

export type RefineSpec = z.infer<typeof RefineSpecSchema>;
