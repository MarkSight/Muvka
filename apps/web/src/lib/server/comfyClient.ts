/**
 * ComfyUI 传输层（Node 侧）：驱动一份已登记的 API 格式 workflow 在 ComfyUI 服务上跑完一次生成。
 *
 * 数据通道：调用方给的 baseUrl + workflow JSON + `GenerationIntent` → 探测注入点 → 上传参考图
 * → `/prompt` 提交 → 轮询 `/history/<promptId>` → 返回 `/view` 结果 URL。
 * 边界：只处理 HTTP 与文件；节点映射、帧数换算、像素计算都在 `packages/providers` 的
 *   `analyzeComfyWorkflow` / `applyWorkflowInputs` 里，本模块不重新推导。凭证不由本模块解析，
 *   baseUrl 由调用方从 provider 配置行取出（个人连接优先，回退系统连接）。
 * 请求参数：像素尺寸总是按项目画幅覆盖 workflow 自带值，时长并入帧数换算；负向提示只有探测到
 *   `negativePromptPath` 时才写进图，H3 的 `weight_dtype` 只在 H3 任务上注入。
 * 超时语义：控制请求默认 30 秒，参考素材上传默认 10 分钟；均可配置。轮询执行预算 20 分钟（明确排队不计入）
 *   （`MUVKA_COMFY_POLL_TIMEOUT_MS`）。轮询超时只表示本地等不到结果，远端任务可能仍在跑，
 *   不代表生成失败——恢复路径见 `pollComfyJobResult`。
 * 连接失败的用户可见后果：抛出 `ComfyConnectionError`，其中文消息直接成为任务失败原因，
 *   而不是底层 fetch 的报错文本。
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { materializeForProvider } from "@muvka/db";
import {
  AsyncJobGenerationFailedError,
  AsyncJobPendingError,
  type ComfyGraph,
  type ComfyOutputRef,
  type ComfyWorkflowMapping,
  type H3WeightDType,
  TTS_REFERENCE_MAX_BYTES,
  type TtsFormat,
  TtsRequestError,
  type TtsResult,
  type TtsSynthesizeInput,
  applyWorkflowInputs,
  comfyViewUrl,
  extractComfyOutput,
  inputContractFromComfy,
  probeComfyWorkflow,
  project,
} from "@muvka/providers";
import {
  type GenerationIntent,
  MAX_GENERATED_MEDIA_BYTES,
  calculateVideoDimensions,
} from "@muvka/shared";
import { MAX_REFERENCE_MEDIA_BYTES } from "@muvka/shared";
import { redactUrl } from "@muvka/shared";
import { sniffAudioFormat } from "./audioUpload";
import { ComfySubmissionError, markComfySubmissionRetryPolicy } from "./comfySubmissionError";
import { runFfmpeg } from "./ffmpeg";
import { resolveTrustedLocalFile } from "./localRefPolicy";
import { fetchWithOutboundPolicy } from "./outboundPolicy";
import { readResponseBytes } from "./resourceBudget";
import { runWithLocalEndpointLease } from "./schedulerPolicy";

const POLL_INTERVAL_FAST_MS = 1500;
const POLL_INTERVAL_SLOW_MS = 3000;
const POLL_FAST_ROUNDS = 10;
// 远端 H3 over Tailscale：光冷启动就要约 5 分钟才进生成，所以默认预算 20 分钟（部署指引要求
// 至少 15 分钟）；可用环境变量覆盖。
const POLL_TIMEOUT_MS = Number(process.env.MUVKA_COMFY_POLL_TIMEOUT_MS ?? 20 * 60_000);
// Node 的计时器超过 32 位有符号整数会退回 1ms。
function configuredTimeout(raw: string | undefined): number | undefined {
  const ms = Number(raw);
  return Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : undefined;
}
const configuredRequestTimeout = configuredTimeout(process.env.MUVKA_COMFY_REQUEST_TIMEOUT_MS);
const REQUEST_TIMEOUT_MS = configuredRequestTimeout ?? 30_000;
// 既有部署显式指定的通用时限继续涵盖上传，专属配置优先。
function uploadTimeoutMs(): number {
  return (
    configuredTimeout(process.env.MUVKA_COMFY_UPLOAD_TIMEOUT_MS) ??
    configuredRequestTimeout ??
    600_000
  );
}
const H3_PIXEL_LIMIT_ENV = "MUVKA_H3_MAX_PIXELS";
const H3_WEIGHT_DTYPE_ENV = "MUVKA_H3_WEIGHT_DTYPE";
const H3_WEIGHT_DTYPES: ReadonlySet<H3WeightDType> = new Set([
  "default",
  "fp8_e4m3fn",
  "fp8_e4m3fn_fast",
  "fp8_e5m2",
]);

/**
 * 让已被模型占掉大部分显存的服务器选一个更小的 H3 latent，同时不抬高 workflow 自己声明的
 * 训练面积上限。缺省仍是探测到的 workflow 上限；部署可以通过 `MUVKA_H3_MAX_PIXELS` 选更低的。
 */
export function h3PixelCeiling(
  task: "fl2va" | "ref2va" | undefined,
  detectedMaxPixels: number | undefined,
  configuredValue = process.env[H3_PIXEL_LIMIT_ENV],
): number | undefined {
  if (!task || detectedMaxPixels === undefined) return detectedMaxPixels;
  const configured = Number(configuredValue);
  if (!Number.isFinite(configured) || configured <= 0) return detectedMaxPixels;
  return Math.min(detectedMaxPixels, Math.floor(configured));
}

/** 只接受 ComfyUI 已知的 H3 loader dtype；部署值非法时沿用 workflow 默认。 */
export function h3WeightDType(
  configuredValue = process.env[H3_WEIGHT_DTYPE_ENV],
): H3WeightDType | undefined {
  if (!configuredValue || !H3_WEIGHT_DTYPES.has(configuredValue as H3WeightDType)) {
    return undefined;
  }
  return configuredValue as H3WeightDType;
}
/** 瞬时连接失败（过期 keep-alive socket、网络抖一下）先重试再判失败，避免一个丢包就把
 * 正常服务器报成「离线」。 */
const MAX_CONNECT_RETRIES = 2;

/** 去掉 baseUrl 末尾的斜杠，拼端点路径时不会出现双斜杠。 */
function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/$/, "");
}

/** 协作取消检查点：已取消就抛 `cancelled`，让调度器按取消而不是失败处理。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("cancelled");
}

/**
 * 连接「尚未建立」的底层错误码：请求体一个字节都没发出去，网关不可能收到任务。
 * `ECONNRESET`、`socket hang up`、`other side closed`、自家超时 `AbortError` 与 5xx 都不在其中——
 * 它们发生时请求可能已经送达，不能当作「未受理」。
 */
const CONNECT_NOT_ESTABLISHED_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** 底层错误是否证明连接根本没建立；只认错误码，不认错误文案。 */
function isConnectNotEstablished(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string" && CONNECT_NOT_ESTABLISHED_CODES.has(direct)) return true;
  const cause = (err as { cause?: { code?: unknown; errors?: unknown } }).cause;
  if (typeof cause?.code === "string" && CONNECT_NOT_ESTABLISHED_CODES.has(cause.code)) return true;
  // 双栈地址族竞速时 undici 会给出 AggregateError：全部子错误都是连接未建立才算。
  if (Array.isArray(cause?.errors) && cause.errors.length > 0) {
    return cause.errors.every((inner) => {
      const code = (inner as { code?: unknown } | null)?.code;
      return typeof code === "string" && CONNECT_NOT_ESTABLISHED_CODES.has(code);
    });
  }
  return false;
}

/**
 * 连不上 ComfyUI 时的连接级错误。自带一句可操作的中文说明，直接作为任务失败原因展示
 * ——不会把 undici 那句难懂的 "fetch failed" 抛给用户。`cause` 留着原始错误供日志排查。
 */
export class ComfyConnectionError extends Error {
  readonly code = "comfy_connection_error";
  /** 底层错误码证明连接未建立（请求没发出去）；其余连接级失败都是「送达未确认」。 */
  readonly connectNotEstablished: boolean;

  /** 固定中文文案里带上 baseUrl，方便用户判断是哪个 ComfyUI；`cause` 保留原始错误。 */
  constructor(baseUrl: string, cause: unknown) {
    super(
      `无法连接到生成服务（ComfyUI ${baseUrl}）：请检查服务是否在线、网络/Tailscale 连接是否正常，然后重试。`,
    );
    this.name = "ComfyConnectionError";
    (this as { cause?: unknown }).cause = cause;
    this.connectNotEstablished = isConnectNotEstablished(cause);
  }
}

export {
  ComfySubmissionError,
  comfySubmissionClass,
  type ComfySubmissionClass,
  type ComfySubmissionStage,
} from "./comfySubmissionError";

/** 协作取消不是失败，绝不打分类标记。 */
function isCancellation(err: unknown): boolean {
  return err instanceof Error && err.message === "cancelled";
}

/** undici 把连接级失败统一报成 TypeError("fetch failed")，真正的原因在 `.cause.code`。
 * 这类错误是瞬时的、值得重试，与 HTTP 错误（由调用方看 res.ok 处理）不同。 */
function isTransientConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = String((err as { cause?: { code?: string } }).cause?.code ?? "").toLowerCase();
  const msg = `${err.message} ${code}`.toLowerCase();
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    msg.includes("other side closed") ||
    msg.includes("terminated") ||
    msg.includes("und_err")
  );
}

/**
 * 带单请求超时、协作取消与瞬时失败重试的 ComfyUI 请求。三条保证：请求要么有响应、要么快速
 * 失败、要么超时，绝不把池挂死；对活着的服务器只丢一个包会重试而不是直接失败；真正的连接
 * 失败抛可读的 {@link ComfyConnectionError}。
 */
async function comfyFetch(
  baseUrl: string,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
  operation: "request" | "upload" | "submit" = "request",
): Promise<Response> {
  const timeoutMs = operation === "upload" ? uploadTimeoutMs() : REQUEST_TIMEOUT_MS;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_CONNECT_RETRIES; attempt++) {
    throwIfAborted(signal);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetchWithOutboundPolicy(url, {
        purpose: "provider",
        init,
        signal: ctrl.signal,
        timeoutMs,
      });
    } catch (err) {
      // 用户/调度器的主动取消不算连接失败。
      if (signal?.aborted) throw new Error("cancelled");
      lastErr = err;
      if (
        operation === "upload" &&
        (ctrl.signal.aborted || (err instanceof Error && err.name === "TimeoutError"))
      ) {
        // 已经等完整个上传窗口。外层任务负责下一次尝试，避免在同一轮重传数遍大文件。
        throw new Error(
          `参考素材上传超时（${timeoutMs / 1000} 秒）。生成任务尚未提交到 ComfyUI。`,
          { cause: err },
        );
      }
      // 自家超时触发（AbortError 但任务 signal 未中止）或瞬时 socket 错误——小退避后重试，
      // 否则抛出可读错误。
      // `/prompt` 提交只有「连接没建立」才重试。其余失败可能已把任务送到
      // 网关，再发一次会在 ComfyUI 里悄悄排两份重复任务。
      const retryable =
        operation === "submit"
          ? isConnectNotEstablished(err)
          : isTransientConnectionError(err) || (err instanceof Error && err.name === "AbortError");
      if (retryable && attempt < MAX_CONNECT_RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      throw new ComfyConnectionError(baseUrl, err);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  throw new ComfyConnectionError(baseUrl, lastErr);
}

/**
 * 一个任务跑完就释放 H3 加载的权重。H3 在调用方是串行的，但它占的模型内存会一直驻留到下一次
 * sampler 分配失败，所以主动释放。清理是尽力而为：失败绝不能盖住生成结果或原始错误。
 */
async function releaseH3Memory(baseUrl: string): Promise<void> {
  try {
    const res = await comfyFetch(
      baseUrl,
      `${trimBase(baseUrl)}/free`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      },
      undefined,
    );
    if (!res.ok) console.warn(`[comfy] H3 memory cleanup returned HTTP ${res.status}`);
  } catch (error) {
    console.warn("[comfy] H3 memory cleanup failed", error);
  }
}

/**
 * 取参考素材的字节：http(s) 走受策略约束的下载，其余当成受信本地路径读文件。
 *
 * 远端下载必须限时——下载卡住会把 worker 堵在到达 ComfyUI 之前，任务显示为「运行中」
 * 而远端根本没收到请求。下载总量受 `MAX_REFERENCE_MEDIA_BYTES` 约束。
 */
async function loadBytes(pathOrUrl: string): Promise<{ bytes: ArrayBuffer; name: string }> {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    // 网络参考图必须有时间上限——下载卡住会把 worker 堵在到达 ComfyUI 之前
    // （任务显示「运行中」，远端却始终没收到请求）。
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchWithOutboundPolicy(pathOrUrl, {
        purpose: "remote_media",
        signal: ctrl.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      // 诊断里保留地址形状但脱敏查询串：参考图 URL 常带签名令牌，原文外泄会连令牌一起漏出去。
      throw new Error(
        `参考图下载失败或超时（${redactUrl(pathOrUrl)}）：请检查该资源是否可访问。${err instanceof Error ? err.message : ""}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`Could not fetch reference image (${res.status})`);
    const name = basename(new URL(pathOrUrl).pathname) || "ref.png";
    const bytes = await readResponseBytes(res, MAX_REFERENCE_MEDIA_BYTES, "reference_media");
    return {
      bytes: Uint8Array.from(bytes).buffer,
      name,
    };
  }
  const fullPath = resolveTrustedLocalFile(pathOrUrl);
  const buf = await readFile(fullPath);
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  return { bytes, name: basename(fullPath) };
}

/** 上传图像或已经登记的媒体路径，返回可供 ComfyUI 加载的文件名。 */
async function uploadImage(
  baseUrl: string,
  pathOrUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const { bytes, name } = await loadBytes(pathOrUrl);
  return uploadComfyInput(baseUrl, new Blob([bytes]), name, signal);
}

/** 上传文件到 ComfyUI 的 input 库，返回文件名和可选子目录。 */
async function uploadComfyInput(
  baseUrl: string,
  file: Blob,
  name: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const form = new FormData();
  form.append("image", file, name);
  form.append("overwrite", "true");
  // 上传阶段 `/prompt` 还没发出：ComfyUI 侧的任何失败都打 `not_accepted` 标记（取消除外）。
  try {
    // 任务的取消 signal 刻意不接到 multipart 上传上（中途 abort 会把请求体弄坏——回归 1c1ec45
    // 记录过）；任务取消由上下两处 throwIfAborted 检查点负责。这里只通过 comfyFetch 传
    // 纯超时信号，保证上传卡死也不会把 worker 堵在 `/prompt` 之前。
    const res = await comfyFetch(
      baseUrl,
      `${trimBase(baseUrl)}/upload/image`,
      { method: "POST", body: form },
      undefined,
      "upload",
    );
    throwIfAborted(signal);
    if (!res.ok) throw new Error(`ComfyUI image upload failed (${res.status})`);
    const data = (await res.json()) as { name?: string; subfolder?: string };
    throwIfAborted(signal);
    if (!data.name) throw new Error("ComfyUI upload returned no name");
    return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
  } catch (err) {
    if (isCancellation(err) || !(err instanceof Error)) throw err;
    throw new ComfySubmissionError("not_accepted", "upload", err);
  }
}

/**
 * 把一份 workflow 图提交到 `/prompt`，返回 `prompt_id`；失败一律抛 {@link ComfySubmissionError}
 * 并带分类（取消除外）。不做「送达未确认」类重试：只有连接没建立时才由 `comfyFetch` 重试。
 */
async function queuePrompt(
  baseUrl: string,
  graph: ComfyGraph,
  clientId: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  let res: Response;
  try {
    res = await comfyFetch(
      baseUrl,
      `${trimBase(baseUrl)}/prompt`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: graph, client_id: clientId }),
      },
      signal,
      "submit",
    );
  } catch (err) {
    if (!(err instanceof ComfyConnectionError)) throw err;
    throw err.connectNotEstablished
      ? new ComfySubmissionError("not_accepted", "connect", err)
      : new ComfySubmissionError("maybe_accepted", "prompt_sent", err);
  }
  if (!res.ok) {
    const rejection = new Error(
      `ComfyUI rejected the workflow (${res.status}): ${await res.text().catch(() => "")}`,
    );
    // 5xx 不证明网关没排上队；4xx 是网关明确拒绝。
    throw new ComfySubmissionError(
      res.status >= 500 ? "maybe_accepted" : "rejected",
      "prompt_sent",
      rejection,
    );
  }
  let data: { prompt_id?: string; node_errors?: Record<string, unknown> };
  try {
    data = (await res.json()) as typeof data;
  } catch (err) {
    throw new ComfySubmissionError(
      "maybe_accepted",
      "prompt_sent",
      new Error("ComfyUI returned an unreadable response to the submission", { cause: err }),
    );
  }
  if (data.node_errors && Object.keys(data.node_errors).length > 0) {
    throw new ComfySubmissionError(
      "rejected",
      "prompt_sent",
      new Error(`ComfyUI reported node errors: ${JSON.stringify(data.node_errors).slice(0, 300)}`),
    );
  }
  if (!data.prompt_id) {
    throw new ComfySubmissionError(
      "maybe_accepted",
      "prompt_sent",
      new Error("ComfyUI did not return a prompt id"),
    );
  }
  return data.prompt_id;
}

type ComfyHistoryEntry = {
  outputs?: Record<string, { audio?: ComfyOutputRef[] }>;
  status?: {
    status_str?: string;
    messages?: unknown[];
  };
};

/**
 * 从 history 条目里抽出一句可读的失败原因：取最后一条 `execution_error`，带上节点类型与 id、
 * 截断后的异常消息。history 里没有结构化错误信息时退化成通用文案。
 */
export function comfyExecutionFailure(entry: ComfyHistoryEntry): string {
  const executionError = [...(entry.status?.messages ?? [])]
    .reverse()
    .find(
      (message): message is [string, Record<string, unknown>] =>
        Array.isArray(message) &&
        message[0] === "execution_error" &&
        typeof message[1] === "object",
    )?.[1];
  const nodeType =
    typeof executionError?.node_type === "string" ? executionError.node_type : undefined;
  const nodeId = typeof executionError?.node_id === "string" ? executionError.node_id : undefined;
  const exceptionMessage =
    typeof executionError?.exception_message === "string"
      ? executionError.exception_message.trim()
      : undefined;
  const node = nodeType ? ` at ${nodeType}${nodeId ? ` (${nodeId})` : ""}` : "";
  return `ComfyUI generation failed${node}${exceptionMessage ? `: ${exceptionMessage}` : ""}`;
}

/**
 * 轮询 `/history` 直到出结果或预算耗尽。
 *
 * 前 10 轮 1.5s 一次、之后 3s 一次，兼顾短任务的响应和长任务的压力。生成中途的瞬时连接问题
 * 只是跳过这一轮（`comfyFetch` 自己已重试过），不让一次抖动把还在跑的任务判失败；真取消才抛出。
 * 到点仍无结果抛超时错误——这只说明本地等不到了，远端任务可能还在跑，调用方据此走恢复流程。
 */
async function pollHistory(
  baseUrl: string,
  promptId: string,
  outputNodeId?: string,
  signal?: AbortSignal,
  selectOutput: (
    history: unknown,
    id: string,
    node?: string,
  ) => ComfyOutputRef | undefined = extractComfyOutput,
): Promise<ComfyOutputRef> {
  let deadline = Date.now() + POLL_TIMEOUT_MS;
  let wasQueued = false;
  let round = 0;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const interval = round < POLL_FAST_ROUNDS ? POLL_INTERVAL_FAST_MS : POLL_INTERVAL_SLOW_MS;
    await new Promise((r) => setTimeout(r, interval));
    round += 1;
    // 任务还在生成时遇到瞬时连接抖动不得判失败——继续轮询到截止时间。comfyFetch 已在
    // 单次轮询内重试过，最终仍失败就跳过这一轮。
    let res: Response;
    try {
      res = await comfyFetch(
        baseUrl,
        `${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`,
        {},
        signal,
      );
    } catch (err) {
      if (signal?.aborted) throw err; // 真取消
      continue; // 生成中途的瞬时连接错误 → 下一轮再试
    }
    if (!res.ok) continue;
    const history = (await res.json()) as Record<string, unknown>;
    const entry = history[promptId] as ComfyHistoryEntry | undefined;
    if (!entry) {
      let queued: boolean | undefined;
      try {
        const queueResponse = await comfyFetch(baseUrl, `${trimBase(baseUrl)}/queue`, {}, signal);
        if (queueResponse.ok) {
          const queue = (await queueResponse.json()) as { queue_pending?: unknown } | null;
          if (Array.isArray(queue?.queue_pending))
            queued = queue.queue_pending.some(
              (item: unknown) => Array.isArray(item) && item[1] === promptId,
            );
        }
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      // 只有当前回执的明确排队证据才能暂停预算，未知或查询故障沿用原截止时间。
      if (queued === true || (queued === false && wasQueued))
        deadline = Date.now() + POLL_TIMEOUT_MS;
      wasQueued = queued === true;
      continue;
    }
    if (wasQueued) {
      deadline = Date.now() + POLL_TIMEOUT_MS;
      wasQueued = false;
    }
    if (entry.status?.status_str === "error")
      throw new AsyncJobGenerationFailedError(promptId, comfyExecutionFailure(entry));
    const ref = selectOutput(history, promptId, outputNodeId);
    if (ref) return ref;
  }
  throw new AsyncJobPendingError(
    promptId,
    "ComfyUI 生成超时：远端任务可能仍在运行，请先检查原作业结果。",
  );
}

const DRAMA3_AUDIO_OUTPUT_NODE = "2";

/** Drama3 接收服务器文件路径。部署有目录覆盖时取 ComfyUI 公布的启动参数。 */
function comfyInputDirectory(argv: string[]): string {
  const flagValue = (flag: string) => {
    const exact = argv.indexOf(flag);
    if (exact >= 0) return argv[exact + 1];
    return argv.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  };
  const inputDirectory = flagValue("--input-directory");
  if (inputDirectory) return inputDirectory;
  const baseDirectory = flagValue("--base-directory");
  return baseDirectory ? `${baseDirectory.replace(/[\\/]+$/, "")}/input` : "input";
}

function drama3AudioOutput(history: unknown, promptId: string): ComfyOutputRef | undefined {
  const entry = (history as Record<string, ComfyHistoryEntry>)[promptId];
  const ref = entry?.outputs?.[DRAMA3_AUDIO_OUTPUT_NODE]?.audio?.[0];
  if (ref?.type === "temp" && typeof ref.filename === "string" && ref.filename.endsWith(".flac")) {
    return { filename: ref.filename, subfolder: ref.subfolder ?? "", type: ref.type };
  }
  if (entry?.status?.status_str === "success") {
    throw new AsyncJobGenerationFailedError(promptId, "ComfyUI returned no Drama3 audio preview");
  }
}

/** PreviewAudio 输出无损 FLAC。转换后交给现有的试听、逐句文件和预混流程。 */
async function convertDrama3Audio(
  bytes: Uint8Array,
  format: TtsFormat,
  signal?: AbortSignal,
): Promise<TtsResult> {
  if (Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "fLaC") {
    throw new Error("ComfyUI did not return valid FLAC audio");
  }
  const dir = await mkdtemp(join(tmpdir(), "muvka-drama3-"));
  const source = join(dir, "preview.flac");
  const target = join(dir, `speech.${format}`);
  try {
    await writeFile(source, bytes, { mode: 0o600 });
    await runFfmpeg(["-hide_banner", "-loglevel", "error", "-i", source, target], {
      signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const audio = await readFile(target);
    if (audio.byteLength === 0) throw new Error("Drama3 output is empty");
    return { bytes: audio, contentType: format === "wav" ? "audio/wav" : "audio/mpeg" };
  } finally {
    await Promise.allSettled([rm(source, { force: true }), rm(target, { force: true })]);
    await rmdir(dir).catch(() => {});
  }
}

/** 调用当前 ComfyUI 实例的 Drama3 节点。语音服务地址由 GPU 侧节点的默认配置提供。 */
export async function runComfyDrama3Tts(
  baseUrl: string,
  input: TtsSynthesizeInput,
  signal?: AbortSignal,
): Promise<TtsResult> {
  if (input.mode !== "reference_clone") {
    throw new TtsRequestError("tts_mode_unsupported", "Drama3 requires a reference recording");
  }
  if (!input.reference.transcript.trim()) {
    throw new TtsRequestError("tts_reference_transcript_required", "Reference transcript required");
  }
  const encoded = /^data:audio\/[^;,]+;base64,(.+)$/.exec(input.reference.audioDataUri)?.[1];
  if (!encoded) throw new Error("Drama3 requires a base64 reference recording");
  const reference = Uint8Array.from(Buffer.from(encoded, "base64"));
  if (reference.byteLength > TTS_REFERENCE_MAX_BYTES) {
    throw new TtsRequestError("tts_reference_too_large", "Reference audio exceeds the size limit");
  }
  const audioFormat = sniffAudioFormat(reference, ["wav", "mp3", "m4a"]);
  if (!audioFormat) throw new Error("Drama3 reference audio format is invalid");

  return runWithLocalEndpointLease(
    "comfyui",
    async () => {
      const base = trimBase(baseUrl);
      let promptId: string;
      try {
        const stats = await comfyFetch(base, `${base}/system_stats`, {}, signal);
        if (!stats.ok) throw new Error(`ComfyUI system stats failed (${stats.status})`);
        const system = (await stats.json())?.system;
        const argv: string[] = Array.isArray(system?.argv)
          ? system.argv.filter((arg: unknown) => typeof arg === "string")
          : [];
        const fingerprint = createHash("sha256").update(reference).digest("hex");
        const name = `muvka-drama3-${fingerprint}.${audioFormat.format}`;
        const file = new Blob([reference], { type: audioFormat.mime });
        const uploaded = await uploadComfyInput(base, file, name, signal);
        if (uploaded !== name) throw new Error("ComfyUI returned an unexpected Drama3 upload name");
        const inputDirectory = comfyInputDirectory(argv).replace(/[\\/]+$/, "");
        promptId = await queuePrompt(
          base,
          {
            "1": {
              class_type: "Drama3TTS",
              inputs: {
                text: input.text,
                reference_audio_path: `${inputDirectory}/${uploaded}`,
                reference_text: input.reference.transcript,
                language: "auto",
                seed: 0,
              },
            },
            [DRAMA3_AUDIO_OUTPUT_NODE]: { class_type: "PreviewAudio", inputs: { audio: ["1", 0] } },
          },
          crypto.randomUUID(),
          signal,
        );
      } catch (error) {
        throw markComfySubmissionRetryPolicy(error);
      }

      try {
        const ref = await pollHistory(
          base,
          promptId,
          DRAMA3_AUDIO_OUTPUT_NODE,
          signal,
          drama3AudioOutput,
        );
        const audio = await comfyFetch(base, comfyViewUrl(base, ref), {}, signal);
        if (!audio.ok) throw new Error(`ComfyUI audio download failed (${audio.status})`);
        const bytes = await readResponseBytes(audio, MAX_GENERATED_MEDIA_BYTES, "generated_media");
        return await convertDrama3Audio(bytes, input.format, signal);
      } catch (error) {
        throwIfAborted(signal);
        if (
          error instanceof AsyncJobPendingError ||
          error instanceof AsyncJobGenerationFailedError
        ) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new AsyncJobPendingError(promptId, `Drama3 audio ${promptId}: ${detail}`, error);
      }
    },
    { signal },
  );
}

/**
 * 跑一次 ComfyUI 生成。先把意图投影到 workflow 探测到的能力上（参考图数量按 LoadImage 位数量收窄），
 * 再执行；整个过程占一条 `comfyui` 本地端点租约，同一端点同时只有一次执行。
 * 租约排队无截止时间，取消信号同时覆盖排队与执行。
 *
 * 返回结果文件的可访问 URL。`onSubmitted` 在拿到 `prompt_id` 后立刻回调一次，
 * 供调用方把远端任务 id 记进 attempt 以便恢复。
 */
export async function runComfyJob(
  baseUrl: string,
  workflowJson: string,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onSubmitted?: (promptId: string) => void,
  options?: ComfyJobOptions,
): Promise<string> {
  return runWithLocalEndpointLease(
    "comfyui",
    () => runComfyJobInternal(baseUrl, workflowJson, intent, signal, onSubmitted, options),
    { signal },
  );
}

/** {@link runComfyJob} 的可选项。 */
export interface ComfyJobOptions {
  /**
   * 提交身份（D-211）：写进 `/prompt` 的 `client_id`，之后可凭它向网关对账。视频派发传候选 id；
   * 不传则每次随机生成（图片等无需对账的调用）。
   */
  clientId?: string;
  /**
   * 全部参考图上传完成、`/prompt` 发出前一刻回调（D-210）。调用方在这里才把候选标成
   * 「提交结果未知」：此前的失败都是 `not_accepted`。回调抛错会中止提交。
   */
  onBeforeQueue?: () => void;
}

/**
 * 一份 ComfyUI 工作流需要几张参考图：LoadImage 位数量加必填的具名链槽。与投影门
 * （{@link runComfyJobInternal} 的可行性判定）同一口径，供无 pin 时的选档共用，防止两处公式漂移。
 */
export function comfyRequiredReferenceImages(mapping: ComfyWorkflowMapping): number {
  return (
    mapping.imagePaths.length + (mapping.linkSlots ?? []).filter((slot) => slot.required).length
  );
}

/**
 * 一次生成能提供几张可填进图片位的参考图：身份参考加首尾帧。无具名帧槽的工作流会把首尾帧
 * 折叠成身份参考，数量不变；有具名帧槽时不折叠，这几个角色都是可填位的素材。供选档在派发前
 * 比较容量，避免把 0 参考的意图派给 N 参考工作流后撞上确定性的投影失败。
 */
export function comfyProvidedReferenceImages(intent: GenerationIntent): number {
  return intent.material.filter(
    (item) =>
      item.role === "identity_ref" || item.role === "first_frame" || item.role === "last_frame",
  ).length;
}

/**
 * {@link runComfyJob} 的实际执行体，调用前提是已持有端点租约。
 *
 * 不可行的投影会带缺口信息抛错：缺 `identity_ref` 时给「还差几张参考图」的可操作提示，其余缺口列出名字。
 * H3 任务跑完会在 finally 里释放显存，成功与失败都释放。
 */
async function runComfyJobInternal(
  baseUrl: string,
  workflowJson: string,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onSubmitted?: (promptId: string) => void,
  options: ComfyJobOptions = {},
): Promise<string> {
  if (!baseUrl) throw new Error("ComfyUI base URL is not configured");
  let graph: ComfyGraph;
  try {
    graph = JSON.parse(workflowJson) as ComfyGraph;
  } catch {
    throw new Error("Stored ComfyUI workflow is not valid JSON");
  }
  const probe = probeComfyWorkflow(graph);
  if (probe.errors.includes("output_node_missing")) {
    throw new Error("ComfyUI workflow has no connected output save node");
  }
  if (probe.errors.includes("prompt_input_missing")) {
    throw new Error("ComfyUI workflow has no detected prompt input");
  }
  const mapping = probe.mapping;
  // 明确命名了关键帧输入的 workflow 保留首/尾帧角色；只暴露 N 个通用 loader 的图，把首尾帧
  // 并进身份参考。MiniMax H3 给关键帧边起了名字，所以走前一个分支。
  const hasFrameSlots =
    Boolean(mapping.imageSlots) ||
    (mapping.linkSlots ?? []).some(
      (slot) => slot.role === "first_frame" || slot.role === "last_frame",
    );
  const projectedIntent = hasFrameSlots
    ? intent
    : {
        ...intent,
        material: intent.material.map((item) =>
          item.role === "first_frame" || item.role === "last_frame"
            ? { ...item, role: "identity_ref" as const }
            : item,
        ),
      };
  const projection = project(projectedIntent, inputContractFromComfy(mapping));
  if (!projection.feasible) {
    const needed = comfyRequiredReferenceImages(mapping);
    const provided = intent.material.filter((m) => m.role === "identity_ref").length;
    if (needed > 0 && projection.gaps.includes("identity_ref")) {
      const plural = needed === 1 ? "" : "s";
      throw new Error(
        `This workflow needs ${needed} reference image${plural}, but ${provided} ${
          provided === 1 ? "was" : "were"
        } provided. Attach the missing reference image${plural}.`,
      );
    }
    throw new Error(`This workflow still needs ${projection.gaps.join(", ")}.`);
  }

  // ── MiniMax H3 边输入 ────────────────────────────────────────────────────
  // H3 把参考图/片段/音轨当作图的边，所以每个上传文件接到一个具名槽位，而不是填一个列表。
  const h3Slots = mapping.linkSlots ?? [];
  const fieldsFor = (predicate: (role: string, kind: string) => boolean): string[] =>
    h3Slots.filter((slot) => predicate(slot.role, slot.kind)).map((slot) => slot.field);
  const refImageFields = fieldsFor((role, kind) => role === "identity_ref" && kind === "image");
  const motionFields = fieldsFor((role) => role === "motion_video");
  const h3AudioFields = fieldsFor((_role, kind) => kind === "audio");
  const frameFields = fieldsFor((role) => role === "first_frame" || role === "last_frame");

  const linkValues: Record<string, string[]> = {};
  /** 把 `values` 的第 i 项上传后填进 `fields` 的第 i 个槽位，任一侧越界就跳过。 */
  const fillLinkSlots = async (fields: string[], values: string[]): Promise<void> => {
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i];
      const path = values[i];
      if (!field || !path) continue;
      linkValues[field] = [await uploadImage(baseUrl, path, signal)];
      throwIfAborted(signal);
    }
  };

  if (h3Slots.length > 0) {
    // 身份参考在前、风格参考在后，共用同一批 ref_image_N 槽位，上限是模型实际接受的张数。
    const images = (projection.payload.images as string[] | undefined) ?? [];
    const styleImages = (projection.payload.style_images as string[] | undefined) ?? [];
    await fillLinkSlots(refImageFields, [...images, ...styleImages]);
    await fillLinkSlots(
      motionFields,
      (projection.payload.motion_videos as string[] | undefined) ?? [],
    );
    await fillLinkSlots(h3AudioFields, (projection.payload.audio as string[] | undefined) ?? []);
    for (const field of frameFields) {
      const value = projection.payload[field];
      if (typeof value === "string" && value) await fillLinkSlots([field], [value]);
    }
  }

  const localImages = mapping.imageSlots
    ? mapping.imageSlots
        .map((slot) => projection.payload[slot.field])
        .filter((value): value is string => typeof value === "string" && value.length > 0)
    : refImageFields.length > 0 && mapping.imagePaths.length === 0
      ? []
      : ((projection.payload.images as string[] | undefined) ?? []);
  const imageNames: string[] = [];
  for (const path of localImages) {
    imageNames.push(await uploadImage(baseUrl, path, signal));
    throwIfAborted(signal);
  }

  // 音频驱动的 lipsync 片段：workflow 声明了 LoadAudio 输入且请求确实带了音频时才用。
  // ComfyUI 的所有上传都进 input/ 目录，所以图片上传通道也能传音频。H3 图上 `audio` 已经表示
  // omni 参考音轨，这里用的是改过名的经典槽位，避免撞车。
  const localAudio =
    h3AudioFields.length > 0
      ? []
      : ((projection.payload.audio as string[] | undefined) ??
        (projection.payload.driving_audio as string[] | undefined) ??
        []);
  const audioNames: string[] = [];
  for (const path of localAudio) {
    audioNames.push(await uploadImage(baseUrl, path, signal));
    throwIfAborted(signal);
  }

  // 用项目画幅与分辨率替换示例 workflow 里的占位像素尺寸，让输出和项目其他素材一致。
  const { width, height } = calculateVideoDimensions(intent.aspect, intent.resolution);

  const submitMapping =
    mapping.h3Task === undefined
      ? mapping
      : { ...mapping, maxPixels: h3PixelCeiling(mapping.h3Task, mapping.maxPixels) };
  const submitGraph = applyWorkflowInputs(graph, submitMapping, {
    prompt: String(projection.payload.prompt ?? ""),
    negativePrompt: String(projection.payload.negative ?? ""),
    h3WeightDType: mapping.h3Task ? h3WeightDType() : undefined,
    imageNames,
    audioNames,
    ...(Object.keys(linkValues).length > 0 ? { linkValues } : {}),
    width,
    height,
    durationSec:
      typeof projection.payload.duration === "number"
        ? projection.payload.duration
        : (intent.durationSec ?? undefined),
    // D-005：intent 里冻结的 seed（旧的直接调用则新生成一个）写进每个 sampler 输入——
    // 用户指定的 seed 会精确执行，同一请求重放可复现。
    seed: intent.seed ?? Math.floor(Math.random() * 2_147_483_647),
    frameRatePolicy: intent.frameRatePolicy ?? undefined,
  });

  const clientId = options.clientId ?? crypto.randomUUID();
  throwIfAborted(signal);
  options.onBeforeQueue?.();
  const promptId = await queuePrompt(baseUrl, submitGraph, clientId, signal);
  onSubmitted?.(promptId);
  try {
    const ref = await pollHistory(baseUrl, promptId, mapping.outputNodeId, signal);
    return comfyViewUrl(baseUrl, ref);
  } finally {
    if (mapping.h3Task) await releaseH3Memory(baseUrl);
  }
}

/**
 * 查一次已经提交出去的远端 ComfyUI 任务，供超时后的恢复使用。
 *
 * 返回 `running` 的三种情况：历史里还没有该 id、还没有可用输出、请求瞬时失败——都不代表失败，
 * 调用方应过一会儿再查。只有 history 明确记了 `error` 才返回 `failed`。整个查询占一条
 * `comfyui` 端点租约。
 */
export async function pollComfyJobResult(
  baseUrl: string,
  workflowJson: string,
  promptId: string,
  signal?: AbortSignal,
): Promise<{ state: "running" | "succeeded" | "failed"; resultUrl?: string; error?: string }> {
  return runWithLocalEndpointLease(
    "comfyui",
    () => pollComfyJobResultInternal(baseUrl, workflowJson, promptId, signal),
    { signal },
  );
}

/** {@link pollComfyJobResult} 的执行体，调用前提是已持有端点租约。 */
async function pollComfyJobResultInternal(
  baseUrl: string,
  workflowJson: string,
  promptId: string,
  signal?: AbortSignal,
): Promise<{ state: "running" | "succeeded" | "failed"; resultUrl?: string; error?: string }> {
  if (!baseUrl) throw new Error("ComfyUI base URL is not configured");
  let graph: ComfyGraph;
  try {
    graph = JSON.parse(workflowJson) as ComfyGraph;
  } catch {
    throw new Error("Stored ComfyUI workflow is not valid JSON");
  }
  const mapping = probeComfyWorkflow(graph).mapping;
  throwIfAborted(signal);
  let res: Response;
  try {
    res = await comfyFetch(
      baseUrl,
      `${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`,
      {},
      signal,
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    return { state: "running" }; // 瞬时连接错误 → 视为仍在跑，稍后再查
  }
  if (!res.ok) return { state: "running" };
  const history = (await res.json()) as Record<string, unknown>;
  const entry = history[promptId] as ComfyHistoryEntry | undefined;
  if (!entry) return { state: "running" };
  if (entry.status?.status_str === "error") {
    return { state: "failed", error: comfyExecutionFailure(entry) };
  }
  const ref = extractComfyOutput(history, promptId, mapping.outputNodeId);
  if (!ref) return { state: "running" };
  return { state: "succeeded", resultUrl: comfyViewUrl(baseUrl, ref) };
}

/** 对账结论（D-211）：`found` 带网关里的 prompt_id；`absent` 两端都可达且都没有；其余一律 `unknown`。 */
export type ComfyReconcileResult =
  | { state: "found"; promptId: string }
  | { state: "absent" }
  | { state: "unknown"; reason: string };

/** {@link reconcileComfySubmission} 的可注入依赖；测试用来替换 fetch 与历史窗口大小。 */
export interface ComfyReconcileDeps {
  fetchImpl?: typeof fetch;
  /** `GET /history?max_items=…` 的窗口大小，缺省 100。 */
  historyMaxItems?: number;
  /** 提交时刻（epoch ms）。历史窗口已满时靠它判断窗口是否覆盖了提交之后的全部记录。 */
  sinceMs?: number;
  signal?: AbortSignal;
}

const RECONCILE_HISTORY_MAX_ITEMS = 100;

type ReconcileSide =
  | { kind: "hit"; promptId: string }
  | { kind: "clear" }
  | { kind: "unknown"; reason: string };

/** 取 `[number, prompt_id, prompt, extra_data, outputs]` 形态里的 extra_data；形状不对返回 null。 */
function extraDataOf(tuple: unknown, index: number): Record<string, unknown> | null {
  if (!Array.isArray(tuple) || tuple.length <= index) return null;
  const extra = tuple[index];
  return extra && typeof extra === "object" && !Array.isArray(extra)
    ? (extra as Record<string, unknown>)
    : null;
}

/** 在 `/queue` 响应里按 client_id 找；形状不认识（含项里缺 client_id）一律 unknown。 */
function scanQueue(body: unknown, clientId: string): ReconcileSide {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  const running = record?.queue_running;
  const pending = record?.queue_pending;
  if (!Array.isArray(running) || !Array.isArray(pending)) {
    return { kind: "unknown", reason: "queue_shape_unrecognized" };
  }
  let unrecognized = false;
  for (const item of [...running, ...pending]) {
    const extra = extraDataOf(item, 3);
    const itemClientId = extra?.client_id;
    if (typeof itemClientId !== "string") {
      // 本客户端提交时一定带 client_id；缺了说明网关没把它透传到队列项，此时无法排除「它就在队列里」。
      unrecognized = true;
      continue;
    }
    const promptId = (item as unknown[])[1];
    if (itemClientId === clientId && typeof promptId === "string") {
      return { kind: "hit", promptId };
    }
  }
  return unrecognized ? { kind: "unknown", reason: "queue_item_unrecognized" } : { kind: "clear" };
}

/** 在 `/history?max_items=…` 响应里按 `prompt[3].client_id` 找；窗口满且覆盖不到提交时刻按 unknown。 */
function scanHistory(
  body: unknown,
  clientId: string,
  maxItems: number,
  sinceMs: number | undefined,
): ReconcileSide {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "unknown", reason: "history_shape_unrecognized" };
  }
  const entries = Object.entries(body as Record<string, unknown>);
  let unrecognized = false;
  let oldestCreate: number | undefined;
  for (const [promptId, entry] of entries) {
    const prompt =
      entry && typeof entry === "object" ? (entry as { prompt?: unknown }).prompt : null;
    const extra = extraDataOf(prompt, 3);
    if (!extra || typeof extra.client_id !== "string") {
      unrecognized = true;
      continue;
    }
    if (extra.client_id === clientId) return { kind: "hit", promptId };
    if (typeof extra.create_time === "number") {
      oldestCreate =
        oldestCreate === undefined ? extra.create_time : Math.min(oldestCreate, extra.create_time);
    }
  }
  if (unrecognized) return { kind: "unknown", reason: "history_entry_unrecognized" };
  if (entries.length >= maxItems) {
    // 历史是有界窗口：窗口已满时，目标可能已被更新的记录挤出。只有最旧条目早于提交时刻，
    // 才说明窗口覆盖了提交之后的全部记录。create_time 的单位（毫秒）未核实。
    const covered = sinceMs !== undefined && oldestCreate !== undefined && oldestCreate <= sinceMs;
    if (!covered) return { kind: "unknown", reason: "history_window_full" };
  }
  return { kind: "clear" };
}

/** 一次只读 GET：非 2xx、网络错误、非 JSON 都返回 unknown 原因，不抛错。 */
async function reconcileGet(
  url: string,
  deps: ComfyReconcileDeps,
): Promise<{ ok: true; body: unknown } | { ok: false; reason: string }> {
  try {
    const res = await fetchWithOutboundPolicy(url, {
      purpose: "provider",
      signal: deps.signal,
      timeoutMs: REQUEST_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
    });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    return { ok: true, body: await res.json() };
  } catch {
    return { ok: false, reason: "unreachable_or_unreadable" };
  }
}

/**
 * 向网关核对一次提交是否被收下（D-211）：查 `GET /queue` 与 `GET /history?max_items=…`，按
 * `client_id`（视频派发传候选 id）匹配。只发 GET，不提交任何生成。
 *
 * 返回 `found`（任一端命中）/ `absent`（两端都可达、响应形状都认识、且都没有）/ `unknown`
 * （任一端不可达或形状不认识）。`/history/{id}` 对不存在的 id 返回 200 与 `{}`，所以这里按 body 判定，
 * 不看状态码。非空 `/queue` 的真实形状与网关是否透传 client_id 未在目标网关上实测，
 * 形状不认识就是 unknown，绝不假装能对账。
 */
export async function reconcileComfySubmission(
  baseUrl: string,
  clientId: string,
  deps: ComfyReconcileDeps = {},
): Promise<ComfyReconcileResult> {
  const base = trimBase(baseUrl);
  const maxItems = deps.historyMaxItems ?? RECONCILE_HISTORY_MAX_ITEMS;
  const [queue, history] = await Promise.all([
    reconcileGet(`${base}/queue`, deps),
    reconcileGet(`${base}/history?max_items=${maxItems}`, deps),
  ]);
  const queueSide: ReconcileSide = queue.ok
    ? scanQueue(queue.body, clientId)
    : { kind: "unknown", reason: `queue_${queue.reason}` };
  const historySide: ReconcileSide = history.ok
    ? scanHistory(history.body, clientId, maxItems, deps.sinceMs)
    : { kind: "unknown", reason: `history_${history.reason}` };
  // 命中优先：一端不可达不影响另一端已经看到它。
  for (const side of [queueSide, historySide]) {
    if (side.kind === "hit") return { state: "found", promptId: side.promptId };
  }
  if (queueSide.kind === "clear" && historySide.kind === "clear") return { state: "absent" };
  const reason = [queueSide, historySide]
    .flatMap((side) => (side.kind === "unknown" ? [side.reason] : []))
    .join(",");
  return { state: "unknown", reason };
}
