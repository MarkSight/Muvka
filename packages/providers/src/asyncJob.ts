/**
 * 通用异步任务传输层：提交一个 JSON 任务，轮询到终态，取回结果 URL。
 *
 * 数据通道：任务 worker（`runAsyncJobTransport`）→ 本模块 → provider 的 HTTP 接口。
 * 远端 job id 由 `onSubmitted` 交给调用方持久化，进程重启后经 `resumeAsyncJobTransport` 接着轮询。
 * 边界：提交/轮询路径、鉴权头与默认 baseUrl 都来自声明式的 provider def，本模块不写任何厂商代码；
 * 上传参考图、下载结果、落库由调用方负责。
 *
 * 不变量：
 *   1. 提交结果不明（网络中断、5xx、响应缺 job id）不得当成失败重试——远端可能已接单并计费，
 *      必须先用 `requestKey` 查回执，再决定要不要重新提交（`packages/shared` 的 `GenerationOutcome` 同此口径）。
 *   2. 提交失败与生成失败分开判定：4xx 是 provider 明确拒绝（鉴权、参数非法），重提无用；
 *      生成失败只由轮询到的终态决定。
 *   3. 轮询超时只表示本进程不再等，不代表远端任务失败。
 */
import type { ProviderConfig, ProviderDef } from "@muvka/shared";
import { withoutTrailingPath } from "./baseUrl.js";

/** 只把协议明确声明的等待状态计为排队，未知状态仍按执行中的预算处理。 */
export function isAsyncJobQueuedState(value: unknown): boolean {
  return (
    typeof value === "string" &&
    ["queued", "pending", "waiting", "queueing", "submitted"].includes(value.toLowerCase())
  );
}

/** 一次轮询的结果；`running` 时 `resultUrl` 与 `error` 都不该被读取。 */
export interface AsyncJobResult {
  state: "queued" | "running" | "succeeded" | "failed";
  resultUrl?: string;
  error?: string;
  /** 完成的任务媒体自带原生音轨时为 true；该类媒体无需另存音频或回退到 TTS。 */
  hasNativeAudio?: boolean;
}

/** 一次异步任务的传输面：`submit` 提交并返回回执，`poll` 查一次状态。 */
export interface AsyncJobTransport {
  /** 提交任务；明确被拒时抛 `AsyncJobRejectedError`。 */
  submit(payload: Record<string, unknown>): Promise<{ jobId: string }>;
  /** 查一次状态；抛异常表示查询本身失败，由调用方决定是否重试。 */
  poll(jobId: string): Promise<AsyncJobResult>;
}

/**
 * 提交的三种结局。`accepted` 的 jobId 要立刻存下来；`failed` 只出现在拿到明确的 4xx 时，
 * 可以安全重提；`submission_unknown` 表示远端可能已经接单、只是回执没能确认，禁止直接重试。
 * `submittedAtMs` 是发起提交时刻的 `Date.now()`（epoch 毫秒），供恢复窗口判断。
 */
export type AsyncJobSubmissionOutcome =
  | { state: "accepted"; jobId: string }
  | { state: "failed"; code: string; accepted: false; message: string }
  | { state: "submission_unknown"; submittedAtMs: number; requestKey?: string };

/**
 * 远端拒绝了这次提交。4xx 表示明确拒绝（鉴权失败、参数非法），同一份 payload 重提无用；
 * `createAsyncJobTransport.submit` 对 5xx 也抛这个类并带上状态码，调用方要按状态码区分。
 */
export class AsyncJobRejectedError extends Error {
  readonly code = "provider_rejected";
  readonly httpStatus?: number;

  /** 保留原始失败文本与状态码；状态码是区分「拒绝」和「网络不明」的唯一依据。 */
  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "AsyncJobRejectedError";
    this.httpStatus = httpStatus;
  }
}

/**
 * 提交阶段没能确认远端是否受理。调用方必须先按 `requestKey` 或 provider 查询对账，
 * 确认远端没有这个任务之后才允许重新提交。
 */
export class AsyncJobSubmissionUnknownError extends Error {
  readonly code = "submission_unknown";
  readonly retry = { retry: false, nextAction: "recover_remote" } as const;
  /** 提交发起时刻，epoch 毫秒。 */
  readonly submittedAtMs: number;
  /** 调用方给的幂等键；缺省时无法用它查回执。 */
  readonly requestKey?: string;

  /** `cause` 只用于日志，不参与判定：任何非 4xx 的提交异常都会走到这里。 */
  constructor(submittedAtMs: number, requestKey?: string, cause?: unknown) {
    super(
      `async job submission outcome is unknown; recover with provider lookup before retrying${requestKey ? ` (requestKey ${requestKey})` : ""}`,
    );
    this.name = "AsyncJobSubmissionUnknownError";
    this.submittedAtMs = submittedAtMs;
    this.requestKey = requestKey;
    (this as { cause?: unknown }).cause = cause;
  }
}

/** 查询失败不是远端生成失败；只有可恢复的 HTTP/网络错误可在原回执上退避。 */
export class AsyncJobPollError extends Error {
  readonly code = "provider_poll_unavailable";
  constructor(
    readonly httpStatus?: number,
    readonly retryable = true,
    cause?: unknown,
  ) {
    super(
      httpStatus === undefined
        ? "Provider status query unavailable"
        : `Poll failed (${httpStatus})`,
    );
    this.name = "AsyncJobPollError";
    (this as { cause?: unknown }).cause = cause;
  }
}

/** 已经受理但本次执行未收回结果；jobId 保留，禁止把 whole-job 重试当成再次提交。 */
export class AsyncJobPendingError extends Error {
  readonly code = "remote_result_pending";
  readonly retry = { retry: false, nextAction: "recover_remote" } as const;
  constructor(
    readonly jobId: string,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "AsyncJobPendingError";
    (this as { cause?: unknown }).cause = cause;
  }
}

/** 仅由成功查询返回的 failed/error/cancelled 业务状态产生。 */
export class AsyncJobGenerationFailedError extends Error {
  readonly code = "remote_generation_failed";
  readonly retry = { retry: false, nextAction: "inspect_failure" } as const;
  constructor(
    readonly jobId: string,
    message: string,
  ) {
    super(message);
    this.name = "AsyncJobGenerationFailedError";
  }
}

/** 兼容旧 transport 的结构化状态和历史错误前缀；不把未知状态猜作拒绝。 */
export function isAsyncJobSubmissionRejected(error: unknown): boolean {
  const status =
    error instanceof AsyncJobRejectedError
      ? error.httpStatus
      : Number(
          (error instanceof Error ? error.message : String(error)).match(
            /^Submit failed \((\d+)\)/i,
          )?.[1],
        );
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

/** `submitAsyncJobTransport` 的可选项。 */
export interface AsyncJobSubmitOptions {
  /** 调用方的幂等键；提交结果不明时靠它向 provider 查回执。 */
  requestKey?: string;
  /** 拿到 jobId 后立即回调，调用方在此持久化远端 id；回调抛错不影响提交结果。 */
  onSubmitted?: (jobId: string) => void;
}

/**
 * 提交一次通用任务，并把「远端是否已受理」这条边界保留下来。
 *
 * 不抛异常：拿不到回执（异常、5xx、响应缺 job id）一律返回 `submission_unknown`，
 * 让调用方先查回执而不是直接重提；只有 4xx 才是确定的拒绝。
 */
export async function submitAsyncJobTransport(
  transport: AsyncJobTransport,
  payload: Record<string, unknown>,
  options: AsyncJobSubmitOptions = {},
): Promise<AsyncJobSubmissionOutcome> {
  const submittedAtMs = Date.now();
  try {
    const { jobId } = await transport.submit(payload);
    if (typeof jobId !== "string" || jobId.length === 0) {
      // HTTP 成功但没带 job id 时，同样无法证明远端没受理：此刻重试可能被收两次费，
      // 所以交给调用方按 requestKey 或 provider 查询去对账。
      return {
        state: "submission_unknown",
        submittedAtMs,
        ...(options.requestKey ? { requestKey: options.requestKey } : {}),
      };
    }
    // 回执才是权威身份。这里的观察者（持久化）失败不能把一个已被受理的远端任务变成可重试结果。
    try {
      options.onSubmitted?.(jobId);
    } catch {
      // 调用方仍会收到已被受理的 jobId，可以自行持久化。
    }
    return { state: "accepted", jobId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (isAsyncJobSubmissionRejected(error)) {
      return { state: "failed", code: "provider_rejected", accepted: false, message };
    }
    // 通用传输层拿不到可靠的「受理」标记，所以保持结果可恢复：
    // 带 requestKey 的调用方可以先查回执，再决定另一次提交是否安全。
    return {
      state: "submission_unknown",
      submittedAtMs,
      ...(options.requestKey ? { requestKey: options.requestKey } : {}),
    };
  }
}

/** 查一次已知远端任务的状态；不提交，也不把异常转成状态。 */
export async function pollAsyncJobTransport(
  transport: AsyncJobTransport,
  jobId: string,
): Promise<AsyncJobResult> {
  return transport.poll(jobId);
}

/** `runAsyncJobTransport` / `resumeAsyncJobTransport` 的可选项。 */
export interface RunAsyncJobOptions {
  /** 取消信号；每个轮询周期开始前检查，已取消时抛 `cancelled`。 */
  signal?: AbortSignal;
  /** 提交结果不明时写进错误对象，供调用方查回执。 */
  requestKey?: string;
  /** 拿到 jobId 后的回调，用于持久化远端 id。 */
  onSubmitted?: (jobId: string) => void;
  /** 轮询间隔，单位 ms；测试注入小值以免真的等待。 */
  pollIntervalMs?: number;
  /** 执行轮询预算，单位 ms，提交返回后才开始计时；明确排队不计入，默认 5 分钟。 */
  pollTimeoutMs?: number;
  /** 睡眠实现，默认 `setTimeout`；测试注入以便立即返回。 */
  sleep?: (ms: number) => Promise<void>;
}

/** 默认轮询间隔，单位 ms。 */
const DEFAULT_POLL_INTERVAL_MS = 2000;
/** 默认轮询预算，单位 ms；从提交返回后开始计，提交本身的耗时不计入。 */
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60_000;

/**
 * 提交并轮询一次任务，成功时返回结果 URL；失败抛异常，由调用方决定任务终态。
 *
 * 异常分类：
 *   - `AsyncJobRejectedError`（或消息形如 `Submit failed (4xx)`）原样抛出，重提无用；
 *   - 其余提交异常包装成 `AsyncJobSubmissionUnknownError`，远端可能已接单；
 *   - 查询抖动在原 id 上退避；业务 failed 抛 `AsyncJobGenerationFailedError`；
 *   - 超时、取消、无法查询或落回执失败抛 `AsyncJobPendingError`，携带受理 id。
 * `onSubmitted` 在第一次轮询前触发；它失败时停止等待，不能丢掉回执后重新提交。
 */
export async function runAsyncJobTransport(
  transport: AsyncJobTransport,
  payload: Record<string, unknown>,
  options: RunAsyncJobOptions = {},
): Promise<string> {
  const submittedAtMs = Date.now();
  let jobId: string;
  try {
    const receipt = await transport.submit(payload);
    jobId = receipt.jobId;
  } catch (error) {
    if (isAsyncJobSubmissionRejected(error)) {
      throw error;
    }
    throw new AsyncJobSubmissionUnknownError(submittedAtMs, options.requestKey, error);
  }
  if (typeof jobId !== "string" || jobId.length === 0) {
    throw new AsyncJobSubmissionUnknownError(
      submittedAtMs,
      options.requestKey,
      new Error("Submit response missing job id"),
    );
  }
  try {
    options.onSubmitted?.(jobId);
  } catch (error) {
    throw new AsyncJobPendingError(jobId, "Remote receipt persistence failed", error);
  }
  return resumeAsyncJobTransport(transport, jobId, options);
}

/**
 * 进程重启后接着轮询已提交的任务。只接受保存下来的 job id，因此不可能重复提交远端任务；
 * 取消与超时语义和 `runAsyncJobTransport` 的轮询段一致。
 */
export async function resumeAsyncJobTransport(
  transport: AsyncJobTransport,
  jobId: string,
  options: Omit<RunAsyncJobOptions, "onSubmitted"> = {},
): Promise<string> {
  if (typeof jobId !== "string" || jobId.trim().length === 0)
    throw new Error("Missing remote job id");
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  let deadline = Date.now() + timeoutMs;
  let wasQueued = false;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new AsyncJobPendingError(jobId, "cancelled");
    await sleep(intervalMs);
    if (options.signal?.aborted) throw new AsyncJobPendingError(jobId, "cancelled");
    let result: AsyncJobResult;
    try {
      result = await transport.poll(jobId);
    } catch (error) {
      if (error instanceof AsyncJobPollError && error.retryable) continue;
      throw new AsyncJobPendingError(
        jobId,
        "Remote status query failed; recover the saved receipt",
        error,
      );
    }
    if (result.state === "queued") {
      deadline = Date.now() + timeoutMs;
      wasQueued = true;
      continue;
    }
    if (wasQueued) {
      deadline = Date.now() + timeoutMs;
      wasQueued = false;
    }
    if (result.state === "succeeded") {
      if (!result.resultUrl)
        throw new AsyncJobPendingError(jobId, "Provider reported success without a result URL");
      return result.resultUrl;
    }
    if (result.state === "failed")
      throw new AsyncJobGenerationFailedError(jobId, result.error ?? "generation failed");
  }
  throw new AsyncJobPendingError(
    jobId,
    `Generation timed out after ${Math.round(timeoutMs / 60_000)} minutes`,
  );
}

/**
 * 用声明式 def 组装 HTTP 传输：baseUrl + 鉴权头 + 提交/轮询路径。
 *
 * baseUrl 只取 `config.inputValues.baseUrl`，缺省落到 `def.endpoints.baseUrl`；不走
 * `providerBaseUrl` 的 model 级端点合并（generic 传输没有 model 级 baseUrl）。
 * `submit` 非 2xx 带状态码交提交分类器；`poll` 非 2xx/网络故障抛查询错误，
 * 只有 2xx 响应中的业务终态才返回 failed。
 */
export function createAsyncJobTransport(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
): AsyncJobTransport {
  // base 先剥掉与 submitPath 重复的尾段（Base URL 被粘成完整端点的自愈，2026-10-08），
  // 提交与轮询共用这份干净 base——只修提交会让轮询打到 …/submitPath/pollPath。
  const baseUrl = withoutTrailingPath(
    (config.inputValues.baseUrl || def.endpoints.baseUrl).replace(/\/$/, ""),
    def.endpoints.submitPath,
  );
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  const headers = {
    "Content-Type": "application/json",
    [def.endpoints.authHeader]: `${def.endpoints.authPrefix}${config.inputValues.apiKey ?? ""}`,
  };

  return {
    async submit(payload) {
      const res = await fetchImpl(baseUrl + def.endpoints.submitPath, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      if (!res.ok)
        throw new AsyncJobRejectedError(
          `Submit failed (${res.status}): ${await res.text()}`,
          res.status,
        );
      const data = (await res.json()) as Record<string, unknown>;
      // 回执字段名各家不一，按 id / task_id / jobId 的顺序取第一个字符串。
      const jobId = (data.id ?? data.task_id ?? data.jobId) as string | undefined;
      if (typeof jobId !== "string" || jobId.length === 0)
        throw new Error("Submit response missing job id");
      return { jobId };
    },

    async poll(jobId) {
      const path = def.endpoints.pollPath.replace("{id}", encodeURIComponent(jobId));
      let data: Record<string, unknown>;
      try {
        const res = await fetchImpl(baseUrl + path, { headers });
        if (!res.ok)
          throw new AsyncJobPollError(res.status, res.status === 429 || res.status >= 500);
        data = (await res.json()) as Record<string, unknown>;
      } catch (error) {
        if (error instanceof AsyncJobPollError) throw error;
        throw new AsyncJobPollError(undefined, true, error);
      }
      // 状态词表按厂商常见拼写归并：成功 succeeded/success/completed/done，终态失败
      // failed/error/cancelled（cancelled 没有单独的取消态，也走 failed），其余一律按运行中。
      const status = String(data.status ?? data.state ?? "running").toLowerCase();
      if (["succeeded", "success", "completed", "done"].includes(status)) {
        // 结果 URL 也按 url / result_url / output.url 的顺序兜底。
        const url = (data.url ??
          data.result_url ??
          (data.output as Record<string, unknown> | undefined)?.url) as string | undefined;
        return { state: "succeeded", resultUrl: url };
      }
      if (["failed", "error", "cancelled"].includes(status)) {
        return {
          state: "failed",
          error: String(data.error ?? data.message ?? "generation failed"),
        };
      }
      if (isAsyncJobQueuedState(status)) return { state: "queued" };
      return { state: "running" };
    },
  };
}
