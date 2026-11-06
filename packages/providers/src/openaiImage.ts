/**
 * 同步图片生成传输层，读取 OpenAI Images / Seedream 兼容的完成图片响应。
 *
 * 数据通道：宿主解析模型与凭证 → 本模块提交一次请求 → 返回图片 URL / b64，由宿主保存字节。
 * 请求参数原样发送，端点与鉴权头来自声明式 provider 定义；不执行厂商或用户代码。
 * 接口形状由 `__tests__/openaiImage.test.ts` 验证；账号能力和配置行限流归宿主。
 * 不变量：响应直接包含图片，不提供可轮询 job id；同步等待也不能证明中断请求未受理。
 * 明确 4xx（408 除外）按拒绝处理，仅 429 允许既有任务策略重试；网络中断、5xx、408、
 * 读响应失败和不可用成功响应都返回 `submission_unknown`，查明远端结果前不得重新提交。
 */
import {
  type AppliedModelParameter,
  type ProviderConfig,
  type ProviderDef,
  redactSecretValues,
} from "@muvka/shared";
import { AsyncJobSubmissionUnknownError } from "./asyncJob.js";
import { joinProviderUrl, providerBaseUrl } from "./baseUrl.js";
import { IMAGE_SYNC_RESERVED_BODY_KEYS, applyModelParameters } from "./modelParameterWire.js";

export interface OpenAiImageRequest {
  model: string;
  prompt: string;
  /** 模型原生尺寸标识，原样发送，合法档位由宿主模型契约确定。 */
  size?: string;
  n?: number;
  /** 厂商原生附加参数，如水印、响应格式与参考图。 */
  [key: string]: unknown;
}

export interface OpenAiImageResult {
  /** 远端返回的完成图片 URL，由宿主按出站策略下载。 */
  urls: string[];
  /** 响应使用 `b64_json` 时的图片字节，由宿主核验后保存。 */
  b64: string[];
  /** 远端报告的首图尺寸；未提供时缺省。 */
  size?: string;
  raw: Record<string, unknown>;
}

/** 远端明确拒绝的状态与重试声明；其余提交结果使用受理不明错误。 */
export class OpenAiImageRejectedError extends Error {
  readonly code = "provider_rejected";
  readonly httpStatus?: number;
  readonly retry: { retry: boolean };

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "OpenAiImageRejectedError";
    this.httpStatus = httpStatus;
    this.retry = { retry: httpStatus === 429 };
  }
}

interface Resolved {
  baseUrl: string;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  /** 远端错误可能回显凭证，跨回错误边界前移除本次实际使用的密钥。 */
  redact: (text: string) => string;
}

/** 固定端点以定义为准；凭证只用于请求头与错误脱敏，不进入诊断结果。 */
function resolve(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Resolved {
  const baseUrl = providerBaseUrl(def, config).replace(/\/$/, "");
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  const apiKey = (config.inputValues.apiKey ?? "").replace(/^Bearer\s+/i, "").trim();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) {
    headers[def.endpoints.authHeader || "Authorization"] =
      `${def.endpoints.authPrefix ?? "Bearer "}${apiKey}`;
  }
  return {
    baseUrl,
    headers,
    fetchImpl,
    signal,
    redact: (text) => redactSecretValues(text, [apiKey]),
  };
}

/** 兼容标准 `data` 数组与裸 `url` 响应，图片 URL / b64 的字节核验归宿主。 */
function readImages(data: Record<string, unknown>): {
  urls: string[];
  b64: string[];
  size?: string;
} {
  const urls: string[] = [];
  const b64: string[] = [];
  let size: string | undefined;

  const entries = Array.isArray(data.data) ? data.data : undefined;
  if (entries) {
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Record<string, unknown>;
      if (typeof item.url === "string" && item.url.trim().length > 0) urls.push(item.url);
      if (typeof item.b64_json === "string" && item.b64_json.trim().length > 0)
        b64.push(item.b64_json);
      if (size === undefined && typeof item.size === "string") size = item.size;
    }
  }
  if (typeof data.url === "string" && data.url.trim().length > 0) urls.push(data.url);
  if (size === undefined && typeof data.size === "string") size = data.size;

  return { urls, b64, size };
}

/** 保留脱敏后的失败诊断；请求发出后无法证明未受理时禁止任务中心重新提交。 */
function submissionUnknown(
  submittedAtMs: number,
  cause: unknown,
  redact: Resolved["redact"],
): AsyncJobSubmissionUnknownError {
  const safeCause = new Error(redact(cause instanceof Error ? cause.message : String(cause)));
  const error = new AsyncJobSubmissionUnknownError(submittedAtMs, undefined, safeCause);
  error.message = `${error.message}: ${safeCause.message}`;
  return error;
}

/**
 * 提交一次同步图片请求，不在本层重试。
 * 请求前取消不会发送；请求发出后的不明结果保留提交时刻，交宿主先查远端记录。
 */
export async function runOpenAiImage(
  def: ProviderDef,
  config: ProviderConfig,
  request: OpenAiImageRequest,
  deps: {
    fetchImpl: typeof fetch;
    signal?: AbortSignal;
    /** 已冻结的模型专属参数（D-1205），写入请求体顶层；缺省不出现。 */
    modelParameters?: readonly AppliedModelParameter[];
  },
): Promise<OpenAiImageResult> {
  const r = resolve(def, config, deps.fetchImpl, deps.signal);
  const path = def.endpoints.submitPath || "/images/generations";
  // 剥重拼接：Base URL 被粘成完整端点时不再重复 submitPath（2026-10-08 事故）。
  const url = joinProviderUrl(r.baseUrl, path);
  const requestBody: Record<string, unknown> = { ...request };
  applyModelParameters(requestBody, deps.modelParameters, IMAGE_SYNC_RESERVED_BODY_KEYS, {
    nativeAudio: false,
  });
  const body = JSON.stringify(requestBody);
  r.signal?.throwIfAborted();
  const submittedAtMs = Date.now();
  let res: Response;
  let text: string;
  try {
    res = await r.fetchImpl(url, {
      method: "POST",
      headers: r.headers,
      body,
      ...(r.signal ? { signal: r.signal } : {}),
    });
    text = await res.text();
  } catch (cause) {
    throw submissionUnknown(submittedAtMs, cause, r.redact);
  }

  if (!res.ok) {
    let message = text;
    try {
      const parsed = JSON.parse(text) as { error?: unknown } | null;
      const err = parsed?.error;
      if (typeof err === "string") message = err;
      else if (
        err &&
        typeof err === "object" &&
        "message" in err &&
        typeof err.message === "string"
      )
        message = err.message;
    } catch {
      // 非 JSON 拒绝响应保留文本诊断，不据此猜测远端是否受理。
    }
    const failure = `Image generation failed (${res.status}): ${r.redact(message).slice(0, 500)}`;
    if (res.status >= 400 && res.status < 500 && res.status !== 408) {
      throw new OpenAiImageRejectedError(failure, res.status);
    }
    throw submissionUnknown(submittedAtMs, new Error(failure), r.redact);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw submissionUnknown(
      submittedAtMs,
      new Error("Image generation returned a non-JSON body"),
      r.redact,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw submissionUnknown(
      submittedAtMs,
      new Error("Image generation returned an invalid response object"),
      r.redact,
    );
  }
  const result = parsed as Record<string, unknown>;
  const { urls, b64, size } = readImages(result);
  if (urls.length === 0 && b64.length === 0) {
    throw submissionUnknown(
      submittedAtMs,
      new Error("Image generation succeeded but returned no image URL"),
      r.redact,
    );
  }
  return { urls, b64, ...(size ? { size } : {}), raw: result };
}
