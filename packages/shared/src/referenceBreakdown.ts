/**
 * 拉片（参考片逐镜拆解）的共享契约：参数、状态枚举、台词状态与上限常量。
 *
 * 只放 schema 与常量；探测、切镜、视觉说明与识别的逻辑在服务端。标「自评」的数值是本期工程判断。
 */
import { z } from "zod";

/** 切点预筛阈值：值越小越敏感；`step` 是界面滑块的步长。 */
export const BREAKDOWN_SCENE_THRESHOLD = { min: 0.1, max: 0.6, step: 0.05, default: 0.3 } as const;

/** 最短镜头时长，单位 ms；短于它的切点被合并。 */
export const BREAKDOWN_MIN_SHOT_MS = { min: 200, max: 5_000, default: 500 } as const;

/** 参考片最长时长，单位 ms（30 分钟，自评：短剧参考片通常数分钟，30 分钟覆盖整集）。 */
export const BREAKDOWN_MAX_SOURCE_MS = 30 * 60 * 1000;

/** 单次拉片最多做视觉说明的镜头数（自评：控制单次视觉调用量）。 */
export const BREAKDOWN_MAX_VISION_SHOTS = 300;

/** 扫描分段长度，单位 ms（120 秒，自评：单段 ffmpeg 调用可在超时内完成）。 */
export const BREAKDOWN_SEGMENT_MS = 120_000;

/** 每段向前多扫的预滚时长，单位 ms，用来在段边界判定切点。 */
export const BREAKDOWN_PREROLL_MS = 1_000;

/** 送视觉模型的单帧上限，单位 bytes（512 KiB，自评：长边 640 px 的 JPEG 通常 40～150 KiB）。 */
export const BREAKDOWN_FRAME_MAX_BYTES = 512 * 1024;

/** 拉片参数；创建时冻结，换参数重拉是新建一行。 */
export const BreakdownParamsSchema = z
  .object({
    sceneThreshold: z
      .number()
      .min(BREAKDOWN_SCENE_THRESHOLD.min)
      .max(BREAKDOWN_SCENE_THRESHOLD.max)
      .multipleOf(BREAKDOWN_SCENE_THRESHOLD.step)
      .default(BREAKDOWN_SCENE_THRESHOLD.default),
    minShotMs: z
      .number()
      .int()
      .min(BREAKDOWN_MIN_SHOT_MS.min)
      .max(BREAKDOWN_MIN_SHOT_MS.max)
      .default(BREAKDOWN_MIN_SHOT_MS.default),
    /** 是否做逐镜视觉说明。 */
    vision: z.boolean().default(true),
  })
  .strict();

/** 拉片参数类型。 */
export type BreakdownParams = z.infer<typeof BreakdownParamsSchema>;

/** 画面部分的状态。 */
export const BreakdownStateSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

/** 画面部分的阶段。 */
export const BreakdownPhaseSchema = z.enum([
  "probe",
  "scan",
  "frames",
  "vision",
  "summary",
  "done",
]);

/** 整份报告的视觉说明状态。 */
export const BreakdownVisionStateSchema = z.enum([
  "not_requested",
  "unavailable",
  "pending",
  "done",
  "partial",
]);

/** 单个镜头的视觉说明状态。 */
export const BreakdownShotVisionStateSchema = z.enum([
  "pending",
  "done",
  "failed",
  "skipped_limit",
  "not_requested",
  "unavailable",
]);

/** 分镜建议值的整体状态。 */
export const SuggestionStateSchema = z.enum(["pending", "resolved", "superseded"]);

/** 分镜建议值里可单独采纳的字段。 */
export const SuggestionFieldSchema = z.enum(["shotSize", "cameraMovement", "durationSec"]);

/** 建议字段的处理状态。 */
export const SuggestionFieldStateSchema = z.enum(["pending", "adopted", "dismissed"]);

/** 识别块里的一行台词；起止相对参考片起点，单位 ms。 */
const TranscriptLineSchema = z
  .object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
    text: z.string(),
  })
  .strict();

/** 台词识别按块推进，每块一段音频，完成后带回逐行结果。 */
export const TranscriptChunkSchema = z
  .object({
    index: z.number().int().nonnegative(),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
    done: z.boolean(),
    lines: z.array(TranscriptLineSchema),
  })
  .strict();

/** 识别块类型。 */
export type TranscriptChunk = z.infer<typeof TranscriptChunkSchema>;

/** 台词状态：未识别 / 无音轨 / 识别中 / 已识别 / 失败或取消（保留已完成的块）。 */
export const BreakdownDialogueSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("unrecognized"),
      reason: z.enum(["not_started", "transcription_provider_missing"]),
    })
    .strict(),
  z.object({ state: z.literal("no_audio") }).strict(),
  z
    .object({
      state: z.literal("pending"),
      taskId: z.string().min(1),
      chunks: z.array(TranscriptChunkSchema),
    })
    .strict(),
  z
    .object({
      state: z.literal("recognized"),
      providerName: z.string(),
      modelName: z.string(),
      chunks: z.array(TranscriptChunkSchema),
    })
    .strict(),
  z
    .object({
      state: z.enum(["failed", "cancelled"]),
      code: z.string().min(1),
      chunks: z.array(TranscriptChunkSchema),
    })
    .strict(),
]);

/** 台词状态类型。 */
export type BreakdownDialogue = z.infer<typeof BreakdownDialogueSchema>;
