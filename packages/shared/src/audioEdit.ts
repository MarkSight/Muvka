/**
 * 配音剪辑的编辑描述：片段 / 静音 / 变速三种原子操作组成的剪辑表，加上由它推出的衍生方式与样本数。
 *
 * 只放 schema 与纯函数，不读媒体。时间一律是毫秒；输出统一 48 kHz，毫秒 × 48 恒为整数样本，
 * 所以换算没有舍入。
 */
import { z } from "zod";
import { canonicalJsonStringify } from "./canonicalJson.js";

/** 剪辑输出的统一采样率，单位 Hz。 */
export const AUDIO_EDIT_SAMPLE_RATE_HZ = 48_000;
/** 变速倍率下限：保音高变速滤镜单级可保真的范围，超出需级联且音质劣化。 */
export const AUDIO_EDIT_SPEED_MIN = 0.5;
/** 变速倍率上限，理由同下限。 */
export const AUDIO_EDIT_SPEED_MAX = 2.0;
/** 每句（或整段）剪辑表的片段数上限。 */
export const AUDIO_EDIT_MAX_SEGMENTS = 16;
/** 逐句模式一次最多编辑的句数。 */
export const AUDIO_EDIT_MAX_LINES = 64;
/** 单段插入静音上限，单位 ms。 */
export const AUDIO_EDIT_MAX_SILENCE_MS = 5_000;
/** 输出最短时长，单位 ms。 */
export const AUDIO_EDIT_MIN_OUTPUT_MS = 100;
/** 源音频时长上限，单位 ms（15 分钟）。 */
export const AUDIO_EDIT_MAX_SOURCE_MS = 15 * 60_000;

/** 取自某个源候选的区间 `[startMs, endMs)`，左闭右开，单位 ms；空区间由 `checkBody` 拒绝。 */
const ClipSegmentSchema = z
  .object({
    kind: z.literal("clip"),
    sourceCandidateId: z.string().min(1).max(64),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
  })
  .strict();

/** 插入的静音段。 */
const SilenceSegmentSchema = z
  .object({
    kind: z.literal("silence"),
    durationMs: z.number().int().min(10).max(AUDIO_EDIT_MAX_SILENCE_MS),
  })
  .strict();

const SegmentSchema = z.discriminatedUnion("kind", [ClipSegmentSchema, SilenceSegmentSchema]);

/** 变速：`factor` 是倍率（大于 1 变快，两位小数）；`fit` 把片段总长伸缩到目标时长。 */
const SpeedSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("factor"),
      value: z.number().min(AUDIO_EDIT_SPEED_MIN).max(AUDIO_EDIT_SPEED_MAX).multipleOf(0.01),
    })
    .strict(),
  z
    .object({ kind: z.literal("fit"), targetMs: z.number().int().min(AUDIO_EDIT_MIN_OUTPUT_MS) })
    .strict(),
]);

/** 变速描述的推断类型。 */
export type AudioEditSpeed = z.infer<typeof SpeedSchema>;

/** 一句（或整段）的剪辑体字段；clip 必需的检查在各使用处追加，避免 refine 阻断 extend。 */
const editBodyShape = {
  segments: z.array(SegmentSchema).min(1).max(AUDIO_EDIT_MAX_SEGMENTS),
  speed: SpeedSchema,
};

/** 剪辑体的跨片段检查：至少一个 clip（否则输出全是静音），且每个 clip 区间非空。 */
function checkBody(
  body: { segments: readonly { kind: string; startMs?: number; endMs?: number }[] },
  context: z.RefinementCtx,
): void {
  if (!body.segments.some((segment) => segment.kind === "clip")) {
    context.addIssue({ code: "custom", message: "audio_edit_clip_required", path: ["segments"] });
  }
  body.segments.forEach((segment, index) => {
    if (segment.kind === "clip" && (segment.endMs ?? 0) <= (segment.startMs ?? 0)) {
      context.addIssue({
        code: "custom",
        message: "audio_edit_segment_empty",
        path: ["segments", index],
      });
    }
  });
}

const EditBodySchema = z.object(editBodyShape).strict().superRefine(checkBody);

const LineEditSchema = z
  .object({ ...editBodyShape, lineId: z.string().min(1).max(128) })
  .strict()
  .superRefine(checkBody);

const RequestIdSchema = z.string().min(8).max(64);

const LinesRequestSchema = z
  .object({
    mode: z.literal("lines"),
    sourceCandidateId: z.string().min(1).max(64),
    requestId: RequestIdSchema,
    lines: z
      .array(LineEditSchema)
      .min(1)
      .max(AUDIO_EDIT_MAX_LINES)
      .refine(
        (lines) => new Set(lines.map((line) => line.lineId)).size === lines.length,
        "audio_edit_line_duplicate",
      ),
  })
  .strict();

const WholeRequestSchema = z
  .object({
    mode: z.literal("whole"),
    sourceCandidateId: z.string().min(1).max(64),
    requestId: RequestIdSchema,
    edit: EditBodySchema,
  })
  .strict();

/** 剪辑请求：逐句模式只列被编辑的句，整段模式编辑一整条音频。 */
export const AudioEditRequestSchema = z.discriminatedUnion("mode", [
  LinesRequestSchema,
  WholeRequestSchema,
]);

/** 剪辑请求的推断类型。 */
export type AudioEditRequest = z.infer<typeof AudioEditRequestSchema>;

/** 去掉 `requestId` 的剪辑表，即写入衍生参数 `spec` 的内容。 */
export const AudioEditSpecSchema = z.discriminatedUnion("mode", [
  LinesRequestSchema.omit({ requestId: true }),
  WholeRequestSchema.omit({ requestId: true }),
]);

/** 剪辑表的推断类型。 */
export type AudioEditSpec = z.infer<typeof AudioEditSpecSchema>;

/** 一句或整段的剪辑体。 */
export type AudioEditBody = z.infer<typeof EditBodySchema>;

/** 衍生方式中的音频子集；与 `MediaDerivationKind` 的音频成员逐字相同。 */
export type AudioDerivationKind = "audio_trim" | "audio_splice" | "audio_speed";

/** 衍生参数里三个音频成员共用的字段。 */
export const AudioEditDerivationShape = {
  mode: z.enum(["lines", "whole"]),
  /** `audioEditHash` 的结果，与剪辑任务 payload 的 editHash 相同。 */
  editHash: z.string().min(16).max(128),
  /** 完整剪辑表（不含 requestId），可据此重放。 */
  spec: AudioEditSpecSchema,
  /** 实际倍率（fit 已解析）；逐句模式按 lineId 记录，整段模式只有键 `whole`。 */
  speedFactors: z.record(
    z.string().min(1).max(128),
    z.number().min(AUDIO_EDIT_SPEED_MIN).max(AUDIO_EDIT_SPEED_MAX),
  ),
};

/** 剪辑表的哈希：去掉 `requestId` 后的规范 JSON 交给调用方给的哈希函数。 */
export function audioEditHash(request: AudioEditRequest, hash: (text: string) => string): string {
  const { requestId: _requestId, ...spec } = request;
  return hash(canonicalJsonStringify(spec));
}

/** 一个剪辑体里全部片段（含静音）的总时长，单位 ms。 */
function segmentsTotalMs(body: Pick<AudioEditBody, "segments">): number {
  return body.segments.reduce(
    (sum, segment) =>
      sum + (segment.kind === "clip" ? segment.endMs - segment.startMs : segment.durationMs),
    0,
  );
}

/**
 * 求实际变速倍率。`fit` 的倍率 = 总长 / 目标时长，超出 `[0.5, 2.0]` 抛 `audio_edit_fit_out_of_range`。
 *
 * `totalMs` 是片段（含静音）拼接后、变速前的总时长。
 */
export function resolveSpeedFactor(totalMs: number, speed: AudioEditSpeed): number {
  if (speed.kind === "factor") return speed.value;
  const factor = totalMs / speed.targetMs;
  if (factor < AUDIO_EDIT_SPEED_MIN || factor > AUDIO_EDIT_SPEED_MAX) {
    throw new Error("audio_edit_fit_out_of_range");
  }
  return factor;
}

/**
 * 剪辑输出的期望样本数：倍率为 1 时恰好等于各段样本之和，变速时除以倍率后四舍五入。
 *
 * `clipTotalMs` 是全部 clip 段的总时长；静音时长取自剪辑体本身。
 */
export function expectedOutputSamples(
  body: Pick<AudioEditBody, "segments" | "speed">,
  clipTotalMs: number,
): number {
  const silenceMs = body.segments.reduce(
    (sum, segment) => sum + (segment.kind === "silence" ? segment.durationMs : 0),
    0,
  );
  const totalMs = clipTotalMs + silenceMs;
  const factor = resolveSpeedFactor(totalMs, body.speed);
  const samples = totalMs * (AUDIO_EDIT_SAMPLE_RATE_HZ / 1000);
  return factor === 1 ? samples : Math.round(samples / factor);
}

/**
 * 判定整次编辑的衍生方式（聚合所有句，确定且可测）：
 * 任一句有多个 clip、含静音、或 clip 源不是该句当前候选 → `audio_splice`；
 * 否则任一 clip 不是全长 → `audio_trim`；否则（全长、仅变速）→ `audio_speed`；
 * 全长且倍率为 1 → 抛 `audio_edit_noop`。
 *
 * `sourceDurationsMs` 给出各源候选时长；缺失时该 clip 保守地算作被裁剪。
 */
export function audioEditDerivation(
  request: AudioEditRequest,
  currentLineCandidateIds: ReadonlyMap<string, string>,
  sourceDurationsMs: ReadonlyMap<string, number> = new Map(),
): AudioDerivationKind {
  const bodies: { currentId: string | undefined; body: AudioEditBody }[] =
    request.mode === "whole"
      ? [{ currentId: request.sourceCandidateId, body: request.edit }]
      : request.lines.map((line) => ({
          currentId: currentLineCandidateIds.get(line.lineId),
          body: line,
        }));
  let splice = false;
  let trimmed = false;
  let changesSpeed = false;
  for (const { currentId, body } of bodies) {
    const clips = body.segments.filter((segment) => segment.kind === "clip");
    if (clips.length > 1 || clips.length !== body.segments.length) splice = true;
    for (const clip of clips) {
      if (clip.sourceCandidateId !== currentId) splice = true;
      const duration = sourceDurationsMs.get(clip.sourceCandidateId);
      if (clip.startMs > 0 || duration === undefined || clip.endMs < duration) trimmed = true;
    }
    if (resolveSpeedFactor(segmentsTotalMs(body), body.speed) !== 1) changesSpeed = true;
  }
  if (splice) return "audio_splice";
  if (trimmed) return "audio_trim";
  if (changesSpeed) return "audio_speed";
  throw new Error("audio_edit_noop");
}
