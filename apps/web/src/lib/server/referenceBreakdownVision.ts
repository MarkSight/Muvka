/**
 * 拉片逐镜视觉说明：资格判定、单镜分析器与整片批量编排。
 *
 * 数据流：拉片 worker 取各镜代表帧路径 → {@link analyzeBreakdownShots} 逐镜调
 * {@link createBreakdownShotAnalyzer} 产出的分析器 → 结果由 worker 经拉片命令写库。
 * 本模块不落库、不解析项目标题，模型与调用函数由调用方注入。
 * 不变量：system prompt 是宿主常量，不含项目标题、风格与模型名；响应取值必须落在景别 / 运镜枚举内
 * （或 `uncertain`），越界即该镜失败；图片一律经 `visionAttachment.ts` 读取以受字节预算约束。
 * 失败口径：单镜失败只标该镜 `failed`；连续 {@link BREAKDOWN_VISION_CONSECUTIVE_FAILURE_LIMIT} 镜
 * 失败视为模型不可用，剩余镜头标 `failed` 且不再调用；取消信号触发时抛出，不吞成失败。
 * 边界：不走 Skill；不做节奏小结（那是另一次纯文本调用）。
 * 设计来源：docs/designs/2026-11-05-拉片与语音识别.md（D-805）。
 */

import type { LlmCallInput, LlmResponse } from "@muvka/agent";
import {
  BREAKDOWN_MAX_VISION_SHOTS,
  type BreakdownShotVisionStateSchema,
  CameraMovement,
  ShotSize,
} from "@muvka/shared";

import type { DbTransaction, MuvkaDb } from "@muvka/db";
import { z } from "zod";
import { defaultTextModelName, resolveTextLlm } from "./llm";
import { parseJsonObjectWithSchema } from "./novelGeneration";
import { VISION_IMAGES_PER_CALL_MAX, readVisionImageDataUrl } from "./visionAttachment";

/** 视觉说明提示词版本号，随每次请求与结果一起记录；改 prompt 必须同时改它。 */
export const BREAKDOWN_VISION_PROMPT_VERSION = "breakdown-shot-v1";

/** 短于该时长（ms）的镜头只发一张代表帧，运镜按单帧无法判断处理（自评：多帧间隔过短没有运动信息）。 */
export const BREAKDOWN_VISION_SHORT_SHOT_MS = 600;

/** 连续失败多少镜后判定视觉模型不可用（自评：偶发超时不应放弃整片，连续 5 次基本是模型或网络故障）。 */
export const BREAKDOWN_VISION_CONSECUTIVE_FAILURE_LIMIT = 5;

/** 逐镜视觉说明的响应 schema；`.strict()` 拒绝模型自造字段。 */
export const BreakdownShotVisionSchema = z
  .object({
    shotSize: z.union([ShotSize, z.literal("uncertain")]),
    cameraMovement: z.union([CameraMovement, z.literal("uncertain")]),
    action: z.string().max(300),
    notes: z.string().max(300).default(""),
  })
  .strict();

/** 逐镜视觉说明结果。 */
export type BreakdownShotVision = z.output<typeof BreakdownShotVisionSchema>;

/** 单镜视觉说明状态，取共享契约枚举。 */
export type BreakdownShotVisionState = z.infer<typeof BreakdownShotVisionStateSchema>;

/**
 * 逐镜说明 system prompt：只要景别、运镜与一句动作描述；取值必须来自给定枚举，判断不了回 uncertain；
 * 多张图按时间顺序来自同一镜头；不评审美。
 */
const BREAKDOWN_VISION_SYSTEM = `Describe one shot of a reference video from its still frames.
Return one JSON object with shotSize, cameraMovement, action, notes.
shotSize must be one of shotSizeOptions and cameraMovement one of cameraMovementOptions, or "uncertain" when it cannot be judged.
action is one short sentence describing what happens. notes is optional and brief.
When several images are given they are in time order from the same shot.
Do not judge beauty, composition quality, or style.`;

/** 视觉资格判定结果；不可用时 `reason` 区分「没有文本模型」与「模型未声明视觉」。 */
export type BreakdownVisionModelResolution =
  | { state: "available"; modelName: string; providerId: string }
  | { state: "unavailable"; reason: "no_text_model" | "model_not_vision" };

/** 资格判定的可注入依赖，缺省用真实解析函数。 */
export interface BreakdownVisionModelDeps {
  defaultTextModelName?: typeof defaultTextModelName;
  resolveTextLlm?: typeof resolveTextLlm;
}

/**
 * 判断项目默认文本模型能否做视觉说明（fail-closed）：必须在 provider 的静态模型声明里找到该模型
 * 且 `supportsVision === true`；找不到声明（例如只由模型发现得到）或未声明视觉都按 unavailable，
 * 能力未核实不呈现。解析抛错同样按 unavailable，不抛给调用方。
 */
export function resolveBreakdownVisionModel(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  deps: BreakdownVisionModelDeps = {},
): BreakdownVisionModelResolution {
  const pickName = deps.defaultTextModelName ?? defaultTextModelName;
  const resolve = deps.resolveTextLlm ?? resolveTextLlm;
  let resolved: ReturnType<typeof resolveTextLlm>;
  try {
    resolved = resolve(db, projectId, pickName(db, projectId));
  } catch {
    return { state: "unavailable", reason: "no_text_model" };
  }
  const declared = resolved.providerDef.models.find(
    (model) => model.kind === "text" && model.modelName === resolved.modelName,
  );
  if (!declared || declared.kind !== "text" || declared.supportsVision !== true) {
    return { state: "unavailable", reason: "model_not_vision" };
  }
  return { state: "available", modelName: resolved.modelName, providerId: resolved.providerId };
}

/** 分析器输入：镜头时长与按时间顺序排列的代表帧路径（本机路径 / URL / data URL）。 */
export interface BreakdownShotAnalyzerInput {
  durationMs: number;
  framePaths: readonly string[];
}

/** 逐镜分析器；任何失败（解析、超时、单帧超预算）都以抛错表达。 */
export type BreakdownShotAnalyzer = (
  shot: BreakdownShotAnalyzerInput,
) => Promise<BreakdownShotVision>;

/**
 * 创建逐镜分析器。user 消息是版本号、时长与两个枚举的 JSON，外加 1～{@link VISION_IMAGES_PER_CALL_MAX}
 * 张图；镜头短于 {@link BREAKDOWN_VISION_SHORT_SHOT_MS} 只发第一张，且运镜强制为 `uncertain`。
 * 调用走 `structured_generation`，由调用方传入已带用量记录的执行层。
 */
export function createBreakdownShotAnalyzer(input: {
  model: string;
  call: (request: LlmCallInput) => Promise<LlmResponse>;
  abortSignal?: AbortSignal;
}): BreakdownShotAnalyzer {
  return async (shot) => {
    const short = shot.durationMs < BREAKDOWN_VISION_SHORT_SHOT_MS;
    const frames = shot.framePaths.slice(0, short ? 1 : VISION_IMAGES_PER_CALL_MAX);
    if (frames.length === 0) throw new Error("breakdown_shot_frames_missing");
    const response = await input.call({
      system: BREAKDOWN_VISION_SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                promptVersion: BREAKDOWN_VISION_PROMPT_VERSION,
                durationMs: shot.durationMs,
                shotSizeOptions: ShotSize.options,
                cameraMovementOptions: CameraMovement.options,
              }),
            },
            ...frames.map((path) => ({
              type: "image_url" as const,
              image_url: { url: readVisionImageDataUrl(path) },
            })),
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
      BreakdownShotVisionSchema,
      "breakdown shot vision",
    );
    const vision = { ...parsed, notes: parsed.notes ?? "" };
    return short ? { ...vision, cameraMovement: "uncertain" } : vision;
  };
}

/** 批量编排的输入镜头。 */
export interface BreakdownVisionShotInput extends BreakdownShotAnalyzerInput {
  shotId: string;
}

/** 批量编排里单镜的结果；`vision` 只在 `done` 时有值。 */
export interface BreakdownVisionShotResult {
  shotId: string;
  state: BreakdownShotVisionState;
  vision: BreakdownShotVision | null;
}

/**
 * 逐镜依次分析（顺序执行，保证连续失败计数与上限语义确定）。
 * 超过 `BREAKDOWN_MAX_VISION_SHOTS` 的镜头标 `skipped_limit`；全部 done 为 `done`，其余情况
 * （含任何失败或跳过）为 `partial`。取消信号在每镜开始前与分析失败后检查，已触发就抛出而不是标 failed。
 */
export async function analyzeBreakdownShots(input: {
  shots: readonly BreakdownVisionShotInput[];
  analyze: BreakdownShotAnalyzer;
  abortSignal?: AbortSignal;
}): Promise<{ shots: BreakdownVisionShotResult[]; visionState: "done" | "partial" }> {
  const results: BreakdownVisionShotResult[] = [];
  let consecutiveFailures = 0;
  for (const [index, shot] of input.shots.entries()) {
    input.abortSignal?.throwIfAborted();
    if (index >= BREAKDOWN_MAX_VISION_SHOTS) {
      results.push({ shotId: shot.shotId, state: "skipped_limit", vision: null });
      continue;
    }
    if (consecutiveFailures >= BREAKDOWN_VISION_CONSECUTIVE_FAILURE_LIMIT) {
      results.push({ shotId: shot.shotId, state: "failed", vision: null });
      continue;
    }
    try {
      const vision = await input.analyze({
        durationMs: shot.durationMs,
        framePaths: shot.framePaths,
      });
      consecutiveFailures = 0;
      results.push({ shotId: shot.shotId, state: "done", vision });
    } catch {
      // 取消不是模型故障：照原样抛出，由 worker 走取消收口。
      input.abortSignal?.throwIfAborted();
      consecutiveFailures += 1;
      results.push({ shotId: shot.shotId, state: "failed", vision: null });
    }
  }
  const allDone = results.every((shot) => shot.state === "done");
  return { shots: results, visionState: allDone ? "done" : "partial" };
}
