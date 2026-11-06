/**
 * 个人连接试生成（模型参数设计 D-1211）：用用户自己的密钥向供应商发一次最小真实请求，验证连接与模型。
 *
 * 数据通道：试生成路由建行与 `provider_trial` 任务 → {@link runProviderTrial} 读冻结的最小参数、
 * 经交换记录器包装的 fetch 调用图片同步 / 厂商视频 / 通用 TTS 适配器 → 结果文件落 Data Root 的
 * `provider-trials/<userId>/` → {@link settleTrial} 写回终态与脱敏交换摘要。
 * 边界：只服务个人连接（`config.userId === trial.userId`，系统连接会走平台积分，本期不开放）；
 * 不经 `billedMediaDispatch` / `withCreditCharge`——个人凭证本就不扣平台积分，第 2 步的个人连接校验
 * 是这条豁免的机械保证；不带任何专属参数（只验连接与模型，参数验证走正常生成）；结果不登记媒体版本。
 * 不变量：交换记录与 `errorDetail` 都经值级脱敏，密钥不得出现在行里；任务 `maxRetries: 0`，真实付费
 * 请求不可重放，所以本模块抛出的错误一律 `retry: false`；取消落 `cancelled` 并删除半成品文件。
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type MuvkaDb, dataPath, providerConfigs, toDataRef } from "@muvka/db";
import {
  AsyncJobRejectedError,
  AsyncJobSubmissionUnknownError,
  OpenAiImageRejectedError,
  type VendorJobDeps,
  VendorSubmissionUnknownError,
  type VideoJobParams,
  createTtsTransport,
  isVendorVideoTransport,
  runOpenAiImage,
  runVendorVideoJob,
  specializeDefForModel,
} from "@muvka/providers";
import {
  MAX_GENERATED_MEDIA_BYTES,
  type ModelDef,
  type ProviderDef,
  redactSecretValues,
  resolutionShortEdge,
} from "@muvka/shared";
import type { TaskRow } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  type ProviderTrialKind,
  discardTrialResultFile,
  loadTrialRow,
  markTrialRunning,
  settleTrial,
} from "./dataObjects/providerTrialCommands";
import { providerPolicyFetch } from "./outboundPolicy";
import { findVisibleProviderDefinition } from "./providerDefinitions";
import { createExchangeRecorder } from "./providerExchangeRecorder";
import { writeResponseToFile } from "./resourceBudget";
import { hydrateProviderConfig, providerInputValuesFingerprint } from "./secrets";

/** 图片试生成的固定英文测试提示词；用户可传自己的提示词覆盖。 */
export const PROVIDER_TRIAL_PROMPT = "A single red apple on a plain white table, soft daylight.";
/** 视频试生成的固定英文测试提示词。 */
export const PROVIDER_TRIAL_VIDEO_PROMPT = "A calm lake at sunrise, gentle ripples, static camera.";
/** TTS 试生成的固定短句。 */
export const PROVIDER_TRIAL_TTS_TEXT = "Hello, this is a short connection test.";

/** 试生成失败的稳定错误码；界面按码给白话，`errorDetail` 只是脱敏后的补充。 */
export type ProviderTrialErrorCode =
  | "trial_state_invalid"
  | "trial_requires_personal_connection"
  | "trial_credentials_changed"
  | "trial_model_unsupported"
  | "provider_rejected"
  | "submission_unknown"
  | "trial_failed";

/** 永久失败：真实付费请求不可重放，任务中心不得重试。 */
export class ProviderTrialError extends Error {
  readonly retry = { retry: false } as const;

  constructor(
    readonly code: ProviderTrialErrorCode,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ProviderTrialError";
  }
}

/** 试生成的最小请求参数：创建时冻结进行，worker 只读它，不重新推导。 */
const TrialRequestParamsSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("image"),
    prompt: z.string().min(1),
    size: z.string(),
    n: z.literal(1),
  }),
  z.object({
    kind: z.literal("video"),
    prompt: z.string().min(1),
    mode: z.literal("text"),
    durationSec: z.number().positive(),
    resolution: z.string().min(1),
    aspect: z.string().min(1),
    generateAudio: z.literal(false),
  }),
  z.object({
    kind: z.literal("tts"),
    text: z.string().min(1),
    voiceId: z.string().min(1),
    format: z.literal("mp3"),
    language: z.string().optional(),
  }),
]);
type TrialRequestParams = z.infer<typeof TrialRequestParamsSchema>;

/**
 * 连接凭证的比较用指纹：对解密后的整份输入值取哈希，换密钥（即使密钥引用名不变）或改地址都会变。
 * 只存哈希，指纹落库后不能还原出任何凭证值；路由创建行时与 worker 执行前各算一次并比较。
 */
export function trialCredentialFingerprint(config: {
  inputValues: Record<string, string>;
}): string {
  const hydrated = hydrateProviderConfig(config);
  return createHash("sha256")
    .update(providerInputValuesFingerprint(hydrated.inputValues))
    .digest("hex");
}

/** 本期开放试生成的模型：图片同步传输、五个厂商视频传输、通用 TTS；其余（文本、本地工作流等）不可试。 */
export function trialModelSupport(
  def: ProviderDef,
  modelName: string,
): { kind: ProviderTrialKind; model: ModelDef; transport: string } | null {
  const model = def.models.find((candidate) => candidate.modelName === modelName);
  if (!model) return null;
  const transport = specializeDefForModel(def, modelName).transport;
  if (model.kind === "image" && transport === "openai_image") {
    return { kind: "image", model, transport };
  }
  if (model.kind === "video" && isVendorVideoTransport(transport)) {
    return { kind: "video", model, transport };
  }
  if (model.kind === "tts" && transport === "generic_tts" && (model.voices ?? []).length > 0) {
    return { kind: "tts", model, transport };
  }
  return null;
}

/**
 * 组装最小参数摘要（全部取自 `ModelDef` 声明，不带凭证与专属参数）；模型不可试时返回 `null`。
 *
 * 图片：最低档 1K、1 张；视频：`text` 模式、最短声明时长、最低清晰度、16:9（未声明则首个画幅）、无原生
 * 音轨；TTS：固定短句、首个声明音色、首个声明语言（如有）。
 */
export function buildTrialRequestParams(
  def: ProviderDef,
  modelName: string,
  prompt?: string,
): TrialRequestParams | null {
  const support = trialModelSupport(def, modelName);
  if (!support) return null;
  const { model } = support;
  if (model.kind === "image") {
    return { kind: "image", prompt: prompt ?? PROVIDER_TRIAL_PROMPT, size: "1K", n: 1 };
  }
  if (model.kind === "video") {
    const durations = (model.durations ?? []).filter((value) => value > 0);
    const resolutions = [...(model.resolutions ?? [])].sort(
      (left, right) => resolutionShortEdge(left) - resolutionShortEdge(right),
    );
    const aspects = model.aspectRatios ?? [];
    return {
      kind: "video",
      prompt: prompt ?? PROVIDER_TRIAL_VIDEO_PROMPT,
      mode: "text",
      durationSec: durations.length > 0 ? Math.min(...durations) : 5,
      resolution: resolutions[0] ?? "720p",
      aspect: aspects.includes("16:9") ? "16:9" : (aspects[0] ?? "16:9"),
      generateAudio: false,
    };
  }
  if (model.kind === "tts") {
    const voice = model.voices?.[0];
    if (!voice) return null;
    return {
      kind: "tts",
      text: prompt ?? PROVIDER_TRIAL_TTS_TEXT,
      voiceId: voice.voiceId,
      format: "mp3",
      ...(model.languages?.[0] ? { language: model.languages[0] } : {}),
    };
  }
  return null;
}

/** 测试注入点：出站 fetch、结果下载 fetch 与厂商视频的轮询节奏。 */
export interface ProviderTrialDeps {
  /** 供应商端点 fetch，缺省用策略 fetch；会被交换记录器包装。 */
  fetchImpl?: typeof fetch;
  /** 结果文件下载 fetch，缺省用策略 fetch；不进交换记录（只是取回产物）。 */
  downloadFetch?: typeof fetch;
  vendor?: Pick<VendorJobDeps, "sleep" | "pollIntervalMs" | "pollTimeoutMs">;
}

const EXTENSION_BY_TYPE: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
};
const FALLBACK_TYPE: Readonly<Record<ProviderTrialKind, string>> = {
  image: "image/png",
  video: "video/mp4",
  tts: "audio/mpeg",
};

/** 响应类型 → 保存用的媒体类型与扩展名；响应没带或不认识时按模型类别兜底。 */
function mediaTypeFor(kind: ProviderTrialKind, contentType: string | null) {
  const declared = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const mediaType = EXTENSION_BY_TYPE[declared] ? declared : FALLBACK_TYPE[kind];
  return { mediaType, extension: EXTENSION_BY_TYPE[mediaType] ?? "bin" };
}

/** base64 图片的魔数 → 媒体类型；认不出按 PNG。 */
function sniffImageType(bytes: Buffer): string {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return "image/png";
}

/** 试生成的结果文件落点；每条试生成一个文件，名字由行 id 决定。 */
function resultFilePath(userId: string, trialId: string, extension: string): string {
  const full = dataPath("provider-trials", userId, `${trialId}.${extension}`);
  mkdirSync(dirname(full), { recursive: true });
  return full;
}

interface StoredResult {
  ref: string;
  mediaType: string;
}

/** 把远端结果 URL 下载进结果文件；`wx` 保证不覆盖，超限或中途失败由写入函数删半成品。 */
async function downloadResult(
  url: string,
  kind: ProviderTrialKind,
  userId: string,
  trialId: string,
  deps: { downloadFetch: typeof fetch; signal?: AbortSignal },
): Promise<StoredResult> {
  const response = await deps.downloadFetch(url, deps.signal ? { signal: deps.signal } : undefined);
  if (!response.ok) throw new Error(`result download failed (${response.status})`);
  const { mediaType, extension } = mediaTypeFor(kind, response.headers.get("content-type"));
  const full = resultFilePath(userId, trialId, extension);
  await writeResponseToFile(response, full, MAX_GENERATED_MEDIA_BYTES, "provider_trial");
  return { ref: toDataRef(full), mediaType };
}

/** 把内存字节写进结果文件（TTS 与 base64 图片）。 */
function storeBytes(
  bytes: Uint8Array,
  mediaType: string,
  extension: string,
  userId: string,
  trialId: string,
): StoredResult {
  if (bytes.byteLength > MAX_GENERATED_MEDIA_BYTES) throw new Error("result too large");
  const full = resultFilePath(userId, trialId, extension);
  writeFileSync(full, bytes, { flag: "wx", mode: 0o600 });
  return { ref: toDataRef(full), mediaType };
}

/** 失败归类：明确拒绝、结果不明、取消与其余失败，决定行上的错误码。 */
function classifyFailure(
  error: unknown,
  signal: AbortSignal | undefined,
): { code: "cancelled" | "provider_rejected" | "submission_unknown" | "trial_failed" } {
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
    return { code: "cancelled" };
  }
  if (error instanceof AsyncJobRejectedError || error instanceof OpenAiImageRejectedError) {
    return { code: "provider_rejected" };
  }
  if (
    error instanceof AsyncJobSubmissionUnknownError ||
    error instanceof VendorSubmissionUnknownError
  ) {
    return { code: "submission_unknown" };
  }
  const message = error instanceof Error ? error.message : String(error);
  const status = Number(/^(?:submit failed|TTS request failed) \((\d{3})\)/.exec(message)?.[1]);
  if (status >= 400 && status < 500) return { code: "provider_rejected" };
  if (status >= 500) return { code: "submission_unknown" };
  return { code: "trial_failed" };
}

const SUBMISSION_UNKNOWN_NOTE =
  "The provider may have accepted this request and could still bill it.";

/**
 * 试生成任务（`relatedObject` 是试生成行）。
 *
 * 前置校验失败（行不是 queued、连接不是本人的、凭证指纹变了）一律永久失败，并在行上落对应错误码；
 * 校验通过后推进到 running，调用适配器，成功落结果文件并结算 `succeeded`，失败按
 * {@link classifyFailure} 结算并抛 {@link ProviderTrialError}（不重试）；取消结算 `cancelled` 后正常返回。
 */
export async function runProviderTrial(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: ProviderTrialDeps = {},
): Promise<void> {
  const trialId = task.relatedObject?.kind === "provider_trial" ? task.relatedObject.id : null;
  const trial = trialId ? loadTrialRow(db, trialId) : null;
  if (!trial || trial.state !== "queued") throw new ProviderTrialError("trial_state_invalid");

  const reject = (code: ProviderTrialErrorCode): never => {
    settleTrial(db, trial.id, {
      state: "failed",
      exchanges: [],
      omittedExchanges: 0,
      errorCode: code,
    });
    throw new ProviderTrialError(code);
  };

  const config = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.id, trial.providerConfigId))
    .get();
  if (!config || config.userId !== trial.userId) reject("trial_requires_personal_connection");
  if (!config) return;
  if (trialCredentialFingerprint(config) !== trial.credentialFingerprint) {
    reject("trial_credentials_changed");
  }
  const def = findVisibleProviderDefinition(db, trial.userId, trial.providerId);
  const parsedParams = TrialRequestParamsSchema.safeParse(trial.requestParams);
  const support = def ? trialModelSupport(def, trial.modelName) : null;
  if (!def || !support || !parsedParams.success || support.kind !== parsedParams.data.kind) {
    reject("trial_model_unsupported");
    return;
  }
  const params = parsedParams.data;

  if (!markTrialRunning(db, trial.id).ok) throw new ProviderTrialError("trial_state_invalid");

  const hydrated = { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null };
  const secrets = def.inputs
    .filter((input) => input.type === "password")
    .map((input) => hydrated.inputValues[input.key] ?? "")
    .filter((value) => value.length > 0);
  const redact = (text: string) => redactSecretValues(text, secrets);
  const recorder = createExchangeRecorder(deps.fetchImpl ?? providerPolicyFetch, { secrets });
  const downloadFetch = deps.downloadFetch ?? providerPolicyFetch;
  const effective = specializeDefForModel(def, trial.modelName);

  let stored: StoredResult | null = null;
  try {
    if (params.kind === "image") {
      const result = await runOpenAiImage(
        effective,
        hydrated,
        {
          model: trial.modelName,
          prompt: params.prompt,
          size: params.size,
          n: 1,
          response_format: "url",
        },
        { fetchImpl: recorder.fetch, ...(signal ? { signal } : {}) },
      );
      const url = result.urls[0];
      if (url) {
        stored = await downloadResult(url, "image", trial.userId, trial.id, {
          downloadFetch,
          ...(signal ? { signal } : {}),
        });
      } else if (result.b64[0]) {
        const bytes = Buffer.from(result.b64[0], "base64");
        const mediaType = sniffImageType(bytes);
        stored = storeBytes(
          bytes,
          mediaType,
          EXTENSION_BY_TYPE[mediaType] ?? "png",
          trial.userId,
          trial.id,
        );
      } else {
        throw new Error("image trial returned no result");
      }
    } else if (params.kind === "video") {
      const videoParams: VideoJobParams = {
        modelName: trial.modelName,
        prompt: params.prompt,
        mode: "text",
        durationSec: params.durationSec,
        resolution: params.resolution,
        aspect: params.aspect,
        generateAudio: false,
      };
      const url = await runVendorVideoJob(
        support.transport as Parameters<typeof runVendorVideoJob>[0],
        effective,
        hydrated,
        videoParams,
        { fetchImpl: recorder.fetch, ...(signal ? { signal } : {}), ...deps.vendor },
      );
      stored = await downloadResult(url, "video", trial.userId, trial.id, {
        downloadFetch,
        ...(signal ? { signal } : {}),
      });
    } else {
      const transport = createTtsTransport(effective, hydrated, recorder.fetch);
      const speech = await transport.synthesize({
        mode: "preset",
        text: params.text,
        model: trial.modelName,
        voiceId: params.voiceId,
        format: params.format,
        ...(params.language ? { language: params.language } : {}),
      });
      const { mediaType, extension } = mediaTypeFor("tts", speech.contentType);
      stored = storeBytes(speech.bytes, mediaType, extension, trial.userId, trial.id);
    }
  } catch (error) {
    discardTrialResultFile(stored?.ref ?? null);
    const { code } = classifyFailure(error, signal);
    const snapshot = await recorder.snapshot();
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = redact(rawMessage);
    const detail =
      code === "submission_unknown" ? `${SUBMISSION_UNKNOWN_NOTE} ${message}` : message;
    settleTrial(db, trial.id, {
      state: code === "cancelled" ? "cancelled" : "failed",
      exchanges: snapshot.exchanges,
      omittedExchanges: snapshot.omitted,
      errorCode: code === "cancelled" ? undefined : code,
      errorDetail: code === "cancelled" ? undefined : detail,
    });
    if (code === "cancelled") return;
    throw new ProviderTrialError(code, detail.slice(0, 512));
  }

  const snapshot = await recorder.snapshot();
  const settled = settleTrial(db, trial.id, {
    state: "succeeded",
    exchanges: snapshot.exchanges,
    omittedExchanges: snapshot.omitted,
    resultRef: stored.ref,
    resultMediaType: stored.mediaType,
  });
  // 行已被取消路由或连接删除抢先结算：这次写出的文件没有任何行引用，删掉免得留孤儿。
  if (!settled.ok || !settled.value.applied) discardTrialResultFile(stored.ref);
}
