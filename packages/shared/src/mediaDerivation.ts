/**
 * 候选血缘契约：任何「由已有媒体加工出的新候选」都用同一套衍生方式、参数 schema 与来源角色登记，
 * 与媒体类型无关；音频剪辑复用这里，不另起血缘机制。
 *
 * 只放 schema 与幂等键规则；写入命令在服务端 `mediaCandidates.ts`。
 */
import { z } from "zod";
import { AudioEditDerivationShape } from "./audioEdit.js";
import { GridLayoutSchema } from "./imageGrid.js";
import { LightingSpecSchema } from "./visualDirection.js";

/** 衍生方式：图像精修三类加视角光影，加三个音频方式。 */
export const MediaDerivationKind = z.enum([
  "inpaint",
  "mark_edit",
  "grid_split",
  "view_relight",
  "audio_trim",
  "audio_splice",
  "audio_speed",
]);

/** 衍生方式的联合类型。 */
export type MediaDerivationKind = z.infer<typeof MediaDerivationKind>;

/** 来源角色：被加工的主来源 / 蒙版 / 标记合成图 / 拼接片段。 */
export const MediaDerivationSourceRole = z.enum(["base", "mask", "markup", "segment"]);

/** 来源角色的联合类型。 */
export type MediaDerivationSourceRole = z.infer<typeof MediaDerivationSourceRole>;

/** 实际调用的模型引用（`provider::model`）。 */
const ModelRefSchema = z.string().min(1).max(200);

/** 局部重绘：提示词加蒙版边缘羽化像素。 */
export const InpaintParamsSchema = z
  .object({
    kind: z.literal("inpaint"),
    prompt: z.string().min(1).max(4000),
    featherPx: z.number().int().min(0).max(64),
    model: ModelRefSchema,
  })
  .strict();

/** 标记重绘：用户写的指令，`hasMarkup` 表示合成图里带了标记层。 */
export const MarkEditParamsSchema = z
  .object({
    kind: z.literal("mark_edit"),
    instruction: z.string().min(1).max(4000),
    hasMarkup: z.boolean(),
    model: ModelRefSchema,
  })
  .strict();

/** 宫格切分：版式、格子行列与裁出的像素矩形。 */
export const GridSplitParamsSchema = z
  .object({
    kind: z.literal("grid_split"),
    layout: GridLayoutSchema,
    cell: z
      .object({ row: z.number().int().min(0).max(5), col: z.number().int().min(0).max(5) })
      .strict(),
    rect: z
      .object({
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        width: z.number().int().positive(),
        height: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();

/** 视角光影重生成：目标光影参数。 */
export const ViewRelightParamsSchema = z
  .object({
    kind: z.literal("view_relight"),
    lighting: LightingSpecSchema,
    model: ModelRefSchema,
  })
  .strict();

/** 音频裁剪参数。 */
export const AudioTrimParamsSchema = z
  .object({ kind: z.literal("audio_trim"), ...AudioEditDerivationShape })
  .strict();

/** 音频拼接参数。 */
export const AudioSpliceParamsSchema = z
  .object({ kind: z.literal("audio_splice"), ...AudioEditDerivationShape })
  .strict();

/** 音频变速参数。 */
export const AudioSpeedParamsSchema = z
  .object({ kind: z.literal("audio_speed"), ...AudioEditDerivationShape })
  .strict();

/** 衍生参数：按 `kind` 判别，每个成员都是严格对象，多余字段被拒。 */
export const MediaDerivationParamsSchema = z.discriminatedUnion("kind", [
  InpaintParamsSchema,
  MarkEditParamsSchema,
  GridSplitParamsSchema,
  ViewRelightParamsSchema,
  AudioTrimParamsSchema,
  AudioSpliceParamsSchema,
  AudioSpeedParamsSchema,
]);

/** 衍生参数的推断类型。 */
export type MediaDerivationParams = z.infer<typeof MediaDerivationParamsSchema>;

/** 精修任务的幂等键：同一任务重启续跑据此不重复登记。 */
export function refineDerivationKey(taskId: string): string {
  return `refine:${taskId}`;
}

/** 宫格切分的幂等键：每个格子一个。 */
export function gridDerivationKey(taskId: string, row: number, col: number): string {
  return `grid:${taskId}:r${row}c${col}`;
}
