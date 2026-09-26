/**
 * 生成后连续性证据评估器：拿目标主体的预期视觉事实逐帧比对刚生成的图片/视频，给出 pass/warn/fail/
 * unavailable 四态证据。
 *
 * 数据通道：worker 生成完候选后，`mediaCandidates.assessGeneratedCandidateContinuity` → 本模块 →
 * delivery gate 证据行 → `resolveMediaCandidateGateEvidence` → 入口准入。本模块只产证据，不选中、不落库、
 * 不算 stale。
 * 维度（D-014）：character 的 `immutableTraits`/`signatureMarks`、scene 的 `topology`/`anchors`/`palette`、
 * prop 的 `geometry`/`scale`/`ownership`，外加逐帧 state 与跨帧状态变化；只是身份/场景/道具一致性，不是
 * 审美评分。
 * 判定口径不是数值打分，也没有权重：单帧 `match` → pass、`mismatch` → fail、缺证据 → warn
 * （`unavailable` 等于没有证据，绝不算通过）；聚合取最严重的一档；一条 check 都没有时算 warn。
 * 调用预算：一次评估最多抽 3 帧（3 次 ffmpeg）与 3 次 vision 调用；抽帧临时目录在 finally 里清掉。
 * 边界：模型与 vision 客户端由调用方注入（`analyzeFrame`），本模块不解析模型；`unavailable` 只说明证据
 * 拿不到，具体原因写在 `reasonCode`。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现表写入的
 * 调用形态。
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { LlmCallInput, LlmResponse } from "@markartland/agent";
import {
  type AssetFeatureCard,
  type AssetVisualSpec,
  AssetVisualSpecSchema,
} from "@markartland/shared";
import { z } from "zod";
import { type FfmpegCommandRunner, runFfmpeg } from "./ffmpeg";
import { parseJsonObjectWithSchema } from "./novelGeneration";

/**
 * 证据版本号，写进每条评估结果与 delivery gate 行；比对语义变过就换版本，旧行仍按旧版本读。
 */
export const CONTINUITY_QUALITY_EVIDENCE_VERSION = "continuity-quality-v1";
/** vision 提示词版本号，随每帧请求一起发给模型并入结果；改 prompt 必须同时改它。 */
export const CONTINUITY_VISION_PROMPT_VERSION = "continuity-vision-v1";

/**
 * 整条评估的四态：有 fail 就是 fail，有 warn（或一条 check 都没有）就是 warn，全 pass 才是 pass；
 * `unavailable` 表示证据拿不到，不代表通过。
 */
export type ContinuityQualityStatus = "pass" | "warn" | "fail" | "unavailable";
/** 单个 facet 的观察结论；`unavailable` 表示被遮挡或无法判定，不是通过。 */
export type ContinuityFacetStatus = "match" | "mismatch" | "unavailable";

/** 一个要被比对的主体：预期事实（visualSpec）、参考图证据与期望/允许变化的 state。 */
export interface ContinuityQualitySubject {
  subjectId: string;
  kind: "character" | "scene" | "prop";
  /** 参考素材的内容 hash，记录用；本模块不读它做比对。 */
  referenceHash: string;
  /** 预期视觉规范，facet 的期望值从它取（D-002）。 */
  visualSpec: AssetVisualSpec;
  /** 共享 feature card 通道已有的参考图证据；scene 的 `palette` 期望值从这里取。 */
  featureCard?: AssetFeatureCard;
  /** 期望的镜头状态（如 `costume`）；单帧不一致直接判 fail。 */
  expectedState?: Readonly<Record<string, string>>;
  /** 允许跨帧改变的 state 字段；不在表里的字段跨帧变化判 fail。 */
  allowedStateChanges?: readonly string[];
}

/** 模型对某一帧里某个主体的观察。 */
export interface ContinuityFrameObservation {
  subjectId: string;
  visible: boolean;
  /** 按 facet 名给出的结论；缺的 facet 按 `unavailable` 处理。 */
  facets: Partial<Record<string, ContinuityFacetStatus>>;
  /** 该帧观察到的主体状态；与 `expectedState` 比对，并参与跨帧变化检查。 */
  state: Record<string, string>;
  /** 模型自报的置信度；当前只记录，不参与判定。 */
  confidence: "low" | "medium" | "high";
}

/** 送进 analyzer 的一帧：图片位置（本机路径或 URL）与时间戳。 */
export interface ContinuityVisionFrameInput {
  imagePath: string;
  /** 该帧在视频中的时间点，单位 ms；图片为 `null`。 */
  timestampMs: number | null;
  subjects: readonly ContinuityQualitySubject[];
}

/** vision 通道的可注入实现；返回该帧里各主体的观察，调用失败按证据不可用处理。 */
export type ContinuityVisionAnalyzer = (
  input: ContinuityVisionFrameInput,
) => Promise<readonly ContinuityFrameObservation[]>;

/** 一条比对结论，`checkId` 为 `主体:facet:时间戳`（图片用 `image`）。 */
export interface ContinuityQualityCheck {
  checkId: string;
  subjectId: string;
  subjectKind: ContinuityQualitySubject["kind"];
  facet: string;
  status: Exclude<ContinuityQualityStatus, "unavailable">;
  /** 该 check 所属帧的时间点，单位 ms；图片与跨帧 check 为 `null`。 */
  frameTimestampMs: number | null;
  detailCode: string;
}

/** 一次评估的完整证据：状态、逐条 check、抽到的帧时间戳与调用次数。 */
export interface ContinuityQualityEvaluation {
  status: ContinuityQualityStatus;
  candidateId: string;
  candidateHash: string;
  evidenceVersion: typeof CONTINUITY_QUALITY_EVIDENCE_VERSION;
  visionModelId: string | null;
  visionPromptVersion: typeof CONTINUITY_VISION_PROMPT_VERSION;
  /** 实际抽到的视频帧时间点（升序），单位 ms；图片评估为空数组。 */
  frameTimestampsMs: number[];
  checks: ContinuityQualityCheck[];
  /** 本次评估实际花掉的调用次数，供预算核对；抽帧失败时按已尝试的次数计。 */
  calls: { ffmpeg: number; vision: number };
  /** 只在 `unavailable` 时出现，说明证据为什么拿不到。 */
  reasonCode?:
    | "vision_model_unavailable"
    | "frame_extraction_unavailable"
    | "required_subjects_missing";
}

/** `evaluateContinuityQuality` 的输入。 */
export interface EvaluateContinuityQualityInput {
  candidateId: string;
  /** 候选媒体文件的内容 hash，原样带进证据；本模块不校验它。 */
  candidateHash: string;
  mediaKind: "image" | "video";
  /** 本机媒体路径；视频会按它抽帧。 */
  mediaPath: string;
  /** 视频时长，单位秒（D-019），只有视频用；缺失或非正数按抽帧失败处理。 */
  durationSec?: number;
  subjects: readonly ContinuityQualitySubject[];
  /** 实际使用的 vision 模型名，只记录进证据；模型解析在调用方。 */
  visionModelId?: string;
}

/** 可注入依赖：vision 分析器、ffmpeg 执行器与自定义抽帧（测试与 worker 各自替换其中一部分）。 */
export interface ContinuityQualityEvaluatorDependencies {
  analyzeFrame?: ContinuityVisionAnalyzer;
  runCommand?: FfmpegCommandRunner;
  extractVideoFrames?: (input: {
    sourcePath: string;
    durationSec: number;
  }) => Promise<Array<{ imagePath: string; timestampMs: number }>>;
}

/**
 * 各主体类型要比对的 facet，来自 D-014 的检查项清单。这里只列维度，不给权重：单条 facet 的结论来自模型
 * 的 match/mismatch/unavailable，聚合靠下面的严重度顺序，没有数值分。
 */
const FACETS_BY_KIND = {
  character: ["immutableTraits", "signatureMarks"],
  scene: ["topology", "anchors", "palette"],
  prop: ["geometry", "scale", "ownership"],
} as const;

/** 模型给出的 facet 结论枚举。 */
const FACET_OBSERVATION_SCHEMA = z.enum(["match", "mismatch", "unavailable"]);
/**
 * 模型返回体的 schema：一次最多 100 条观察，`subjectId` 与 state 值各限 200 字符。
 * `facets`/`state` 默认空对象（只回 `visible` 与 `confidence` 也算合法）；`.strict()` 让多余字段直接失败，
 * 防止模型自由发挥的键混进证据。
 */
const VISION_OBSERVATION_SCHEMA = z
  .object({
    observations: z
      .array(
        z
          .object({
            subjectId: z.string().trim().min(1).max(200),
            visible: z.boolean(),
            facets: z.record(FACET_OBSERVATION_SCHEMA).default({}),
            state: z.record(z.string().trim().max(200)).default({}),
            confidence: z.enum(["low", "medium", "high"]),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

/**
 * vision 评估的 system prompt，固定常量：不含项目标题、资产名、风格或模型选择（D-022）。
 * 每帧的期望事实（subjectId、kind、expected、expectedState）走 user 消息，与图片一起发。
 * 明文要求模型不评审美，遮挡或判不出来时回 `unavailable`，不许把缺证据当通过。
 */
const CONTINUITY_VISION_SYSTEM = `Evaluate only continuity facts for the named required subjects in this image.
Return one JSON object with observations[]. For every subject return subjectId, visible, facets, state, confidence.
Facet values are match, mismatch, or unavailable. Do not score beauty, composition, style quality, or creativity.
Compare character immutableTraits/signatureMarks; scene topology/anchors/palette; prop geometry/scale/ownership.
Use unavailable when a fact is occluded or cannot be established. Never infer a pass from missing evidence.`;

/**
 * 取主体在提示词里要发给模型的期望 facet 值。
 *
 * `kind` 与 `visualSpec.kind` 不一致时抛 `continuity_subject_kind_mismatch`：拿错维度的期望值去比对没有意义。
 * scene 的 `palette` 取 `featureCard`（visualSpec 里没有这个字段）；缺值是 null，照发给模型表示「没有约定」。
 */
function expectedFacetPayload(subject: ContinuityQualitySubject): Record<string, unknown> {
  const spec = AssetVisualSpecSchema.parse(subject.visualSpec);
  if (subject.kind === "character" && spec.kind === "character") {
    return {
      immutableTraits: spec.immutableTraits,
      signatureMarks: spec.signatureMarks,
    };
  }
  if (subject.kind === "scene" && spec.kind === "scene") {
    return {
      topology: spec.topology ?? null,
      anchors: spec.anchors,
      palette: subject.featureCard?.palette ?? [],
    };
  }
  if (subject.kind === "prop" && spec.kind === "prop") {
    return {
      geometry: spec.geometry ?? null,
      scale: spec.scale ?? null,
      ownership: spec.ownerCharacterIds,
    };
  }
  throw new Error("continuity_subject_kind_mismatch");
}

/** 按扩展名猜图片 MIME，未知一律按 `image/png`（抽帧产物就是 png）；查询串先去掉。 */
function imageMime(path: string): string {
  const extension = extname(path.split("?", 1)[0] ?? path).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  return "image/png";
}

/** 转成 vision 请求里的 URL：`http(s):`/`data:` 原样用，其余按本机路径读成 base64 data URL。 */
function imageUrl(path: string): string {
  if (/^(https?:|data:)/i.test(path)) return path;
  return `data:${imageMime(path)};base64,${readFileSync(path).toString("base64")}`;
}

/**
 * 复用 feature card 那套「图片 + 结构化 LLM」通道的 vision 分析器。
 *
 * 每次调用发一条 user 消息：期望事实 JSON 加一张图。`model` 由调用方解析后传入，本模块不解析模型；
 * `abortSignal` 也由调用方给。响应走 `parseJsonObjectWithSchema`，模型没回合法 JSON 就抛错，由
 * `evaluateContinuityQuality` 收成 `vision_model_unavailable`。
 */
export function createContinuityVisionAnalyzer(input: {
  model: string;
  call: (request: LlmCallInput) => Promise<LlmResponse>;
  abortSignal?: AbortSignal;
}): ContinuityVisionAnalyzer {
  return async (frame) => {
    const expected = frame.subjects.map((subject) => ({
      subjectId: subject.subjectId,
      kind: subject.kind,
      expected: expectedFacetPayload(subject),
      expectedState: subject.expectedState ?? {},
    }));
    const response = await input.call({
      system: CONTINUITY_VISION_SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: JSON.stringify({ promptVersion: CONTINUITY_VISION_PROMPT_VERSION, expected }),
            },
            { type: "image_url", image_url: { url: imageUrl(frame.imagePath) } },
          ],
        },
      ],
      tools: [],
      model: input.model,
      purpose: "structured_generation",
      abortSignal: input.abortSignal,
    });
    const parsed = parseJsonObjectWithSchema(
      response.text,
      VISION_OBSERVATION_SCHEMA,
      "continuity quality observation",
    );
    return parsed.observations.map((observation) => ({
      ...observation,
      facets: observation.facets ?? {},
      state: observation.state ?? {},
    }));
  };
}

/** 该主体真正有期望值的 facet：null/undefined 或空数组的维度不参与比对，避免拿空期望判出 mismatch。 */
function expectedFacets(subject: ContinuityQualitySubject): string[] {
  const payload = expectedFacetPayload(subject);
  return FACETS_BY_KIND[subject.kind].filter((facet) => {
    const value = payload[facet];
    return value !== null && value !== undefined && (!Array.isArray(value) || value.length > 0);
  });
}

/** 严重度序号（fail 2 > warn 1 > pass 0）；当前仓库内没有调用方。 */
function rank(status: Exclude<ContinuityQualityStatus, "unavailable">): number {
  return status === "fail" ? 2 : status === "warn" ? 1 : 0;
}

/**
 * 把逐条 check 聚合成总状态：有 fail 就是 fail，否则有 warn 就是 warn，全 pass 才是 pass。
 * 一条 check 都没有时返回 warn —— 没有证据不等于通过。
 */
function aggregate(checks: readonly ContinuityQualityCheck[]): ContinuityQualityStatus {
  if (checks.length === 0) return "warn";
  if (checks.some((check) => check.status === "fail")) return "fail";
  if (checks.some((check) => check.status === "warn")) return "warn";
  return "pass";
}

/**
 * 确定性抽取首/中/尾三帧（D-014）：0 ms、时长中点、时长减 50 ms；帧图写进 `os.tmpdir()` 下的临时目录。
 *
 * 尾帧取时长减 50 ms 而不是正结尾；这个余量的出处未核实。
 * 每帧一次 `runFfmpeg`，`-ss` 放在 `-i` 之前做输入侧定位，`-frames:v 1` 只取一帧。
 * 失败时先删临时目录，再把已发生的调用次数挂到错误对象上抛出；成功时返回的 `cleanup` 由调用方在 finally
 * 里调用。`durationSec` 非有限数或 ≤ 0 时抛 `continuity_video_duration_invalid`。
 */
async function extractThreeFrames(input: {
  sourcePath: string;
  durationSec: number;
  runCommand?: FfmpegCommandRunner;
}): Promise<{
  frames: Array<{ imagePath: string; timestampMs: number }>;
  cleanup: () => void;
  calls: number;
}> {
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    throw new Error("continuity_video_duration_invalid");
  }
  const directory = mkdtempSync(join(tmpdir(), "continuity-quality-"));
  const timestampsMs = [
    0,
    Math.round(input.durationSec * 500),
    Math.max(0, Math.round(input.durationSec * 1000) - 50),
  ];
  const frames = timestampsMs.map((timestampMs, index) => ({
    imagePath: join(directory, `frame-${index}.png`),
    timestampMs,
  }));
  let calls = 0;
  try {
    for (const frame of frames) {
      calls += 1;
      await runFfmpeg(
        [
          "-y",
          "-ss",
          (frame.timestampMs / 1000).toFixed(3),
          "-i",
          input.sourcePath,
          "-frames:v",
          "1",
          frame.imagePath,
        ],
        { runCommand: input.runCommand },
      );
    }
    return { frames, calls, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { calls });
  }
}

/** check 的稳定 id：`主体:facet:时间戳`（图片与跨帧 check 的时间戳为 `null`，写成 `image`）。 */
function checkId(subjectId: string, facet: string, timestampMs: number | null): string {
  return `${subjectId}:${facet}:${timestampMs ?? "image"}`;
}

/**
 * 把逐帧观察折成 check 列表。
 *
 * 逐主体逐帧：模型没给观察或标了不可见都记一条 `visibility` warn 并跳过该帧；可见帧按 `expectedFacets`
 * 比 facet（mismatch → fail，match → pass，其他 → warn），再把 state 与 `expectedState` 比对（不一致 → fail）。
 * 所有帧都不可见的主体到此为止，不做跨帧检查；可见过的主体再查 state 跨帧变化：同一字段出现多个值且不在
 * `allowedStateChanges` 里 → fail（facet 名为 `cross_frame:<字段>`，时间戳为 null）。
 * 返回稳定的排序（主体 → 时间戳 → facet），供证据逐条比对。
 */
function evaluateObservations(
  subjects: readonly ContinuityQualitySubject[],
  frames: readonly {
    timestampMs: number | null;
    observations: readonly ContinuityFrameObservation[];
  }[],
): ContinuityQualityCheck[] {
  const checks: ContinuityQualityCheck[] = [];
  for (const subject of subjects) {
    const allowedChanges = new Set(subject.allowedStateChanges ?? []);
    const visibleStates = new Map<string, Set<string>>();
    let visibleFrames = 0;
    for (const frame of frames) {
      const observation = frame.observations.find((item) => item.subjectId === subject.subjectId);
      if (!observation?.visible) {
        checks.push({
          checkId: checkId(subject.subjectId, "visibility", frame.timestampMs),
          subjectId: subject.subjectId,
          subjectKind: subject.kind,
          facet: "visibility",
          status: "warn",
          frameTimestampMs: frame.timestampMs,
          detailCode: observation ? "subject_not_visible" : "subject_observation_missing",
        });
        continue;
      }
      visibleFrames += 1;
      for (const facet of expectedFacets(subject)) {
        const verdict = observation.facets[facet] ?? "unavailable";
        checks.push({
          checkId: checkId(subject.subjectId, facet, frame.timestampMs),
          subjectId: subject.subjectId,
          subjectKind: subject.kind,
          facet,
          status: verdict === "mismatch" ? "fail" : verdict === "match" ? "pass" : "warn",
          frameTimestampMs: frame.timestampMs,
          detailCode:
            verdict === "mismatch"
              ? "visual_fact_mismatch"
              : verdict === "match"
                ? "visual_fact_match"
                : "visual_fact_unavailable",
        });
      }
      for (const [field, value] of Object.entries(observation.state)) {
        const values = visibleStates.get(field) ?? new Set<string>();
        values.add(value);
        visibleStates.set(field, values);
        const expected = subject.expectedState?.[field];
        if (expected !== undefined && expected !== value) {
          checks.push({
            checkId: checkId(subject.subjectId, `state:${field}`, frame.timestampMs),
            subjectId: subject.subjectId,
            subjectKind: subject.kind,
            facet: `state:${field}`,
            status: "fail",
            frameTimestampMs: frame.timestampMs,
            detailCode: "continuity_state_mismatch",
          });
        }
      }
    }
    if (visibleFrames === 0) continue;
    for (const [field, values] of visibleStates) {
      if (values.size <= 1 || allowedChanges.has(field)) continue;
      checks.push({
        checkId: checkId(subject.subjectId, `cross_frame:${field}`, null),
        subjectId: subject.subjectId,
        subjectKind: subject.kind,
        facet: `cross_frame:${field}`,
        status: "fail",
        frameTimestampMs: null,
        detailCode: "unapproved_cross_frame_state_change",
      });
    }
  }
  return checks.sort(
    (left, right) =>
      left.subjectId.localeCompare(right.subjectId) ||
      (left.frameTimestampMs ?? -1) - (right.frameTimestampMs ?? -1) ||
      left.facet.localeCompare(right.facet),
  );
}

/**
 * 评估一次候选产物的连续性证据。
 *
 * 没有主体、或没注入 `analyzeFrame` 时直接返回 `unavailable`（`reasonCode` 分别是
 * `required_subjects_missing` 与 `vision_model_unavailable`），不会去抽帧。视频优先用注入的
 * `extractVideoFrames`（必须正好抽到 3 帧，否则算抽帧失败），没注入才用内置的三帧抽帧。
 * 不抛异常：抽帧失败与 vision 调用失败都折成 `unavailable` 并填 `reasonCode`；临时帧目录无论成败都清理。
 * 只产证据，不写库、不选中候选。
 */
export async function evaluateContinuityQuality(
  input: EvaluateContinuityQualityInput,
  dependencies: ContinuityQualityEvaluatorDependencies = {},
): Promise<ContinuityQualityEvaluation> {
  const base = {
    candidateId: input.candidateId,
    candidateHash: input.candidateHash,
    evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
    visionModelId: input.visionModelId ?? null,
    visionPromptVersion: CONTINUITY_VISION_PROMPT_VERSION,
  } as const;
  if (input.subjects.length === 0) {
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: [],
      checks: [],
      calls: { ffmpeg: 0, vision: 0 },
      reasonCode: "required_subjects_missing",
    };
  }
  if (!dependencies.analyzeFrame) {
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: [],
      checks: [],
      calls: { ffmpeg: 0, vision: 0 },
      reasonCode: "vision_model_unavailable",
    };
  }

  let cleanup = () => {};
  let ffmpegCalls = 0;
  let frames: Array<{ imagePath: string; timestampMs: number | null }>;
  try {
    if (input.mediaKind === "image") {
      frames = [{ imagePath: input.mediaPath, timestampMs: null }];
    } else if (dependencies.extractVideoFrames) {
      const extracted = await dependencies.extractVideoFrames({
        sourcePath: input.mediaPath,
        durationSec: input.durationSec ?? 0,
      });
      ffmpegCalls = Math.min(extracted.length, 3);
      if (extracted.length !== 3) throw new Error("continuity_video_requires_three_frames");
      frames = extracted.map((frame) => ({ ...frame }));
    } else {
      const extracted = await extractThreeFrames({
        sourcePath: input.mediaPath,
        durationSec: input.durationSec ?? 0,
        runCommand: dependencies.runCommand,
      });
      frames = extracted.frames;
      ffmpegCalls = extracted.calls;
      cleanup = extracted.cleanup;
    }
  } catch (error) {
    const calls =
      error && typeof error === "object" && "calls" in error && typeof error.calls === "number"
        ? error.calls
        : ffmpegCalls;
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: [],
      checks: [],
      calls: { ffmpeg: Math.min(calls, 3), vision: 0 },
      reasonCode: "frame_extraction_unavailable",
    };
  }

  let visionCalls = 0;
  try {
    const observed: Array<{
      timestampMs: number | null;
      observations: readonly ContinuityFrameObservation[];
    }> = [];
    for (const frame of frames) {
      visionCalls += 1;
      const observations = await dependencies.analyzeFrame({
        imagePath: frame.imagePath,
        timestampMs: frame.timestampMs,
        subjects: input.subjects,
      });
      observed.push({ timestampMs: frame.timestampMs, observations });
    }
    const checks = evaluateObservations(input.subjects, observed);
    return {
      ...base,
      status: aggregate(checks),
      frameTimestampsMs: frames.flatMap((frame) =>
        frame.timestampMs === null ? [] : [frame.timestampMs],
      ),
      checks,
      calls: { ffmpeg: ffmpegCalls, vision: visionCalls },
    };
  } catch {
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: frames.flatMap((frame) =>
        frame.timestampMs === null ? [] : [frame.timestampMs],
      ),
      checks: [],
      calls: { ffmpeg: ffmpegCalls, vision: visionCalls },
      reasonCode: "vision_model_unavailable",
    };
  } finally {
    cleanup();
  }
}
