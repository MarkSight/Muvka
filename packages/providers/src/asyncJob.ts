import type { ProviderConfig, ProviderDef } from "@markartland/shared";

/**
 * Generic async-job transport for image/video generation: submit a JSON job,
 * poll until done. URLs and auth come from the declarative provider def —
 * never from executable vendor code.
 */

export interface AsyncJobResult {
  state: "running" | "succeeded" | "failed";
  resultUrl?: string;
  error?: string;
  /** Set when the completed job's media carries its own native audio track. */
  hasNativeAudio?: boolean;
}

export interface AsyncJobTransport {
  submit(payload: Record<string, unknown>): Promise<{ jobId: string }>;
  poll(jobId: string): Promise<AsyncJobResult>;
}

export type AsyncJobSubmissionOutcome =
  | { state: "accepted"; jobId: string }
  | { state: "failed"; code: string; accepted: false; message: string }
  | { state: "submission_unknown"; submittedAtMs: number; requestKey?: string };

export class AsyncJobRejectedError extends Error {
  readonly code = "provider_rejected";
  readonly httpStatus?: number;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = "AsyncJobRejectedError";
    this.httpStatus = httpStatus;
  }
}

export class AsyncJobSubmissionUnknownError extends Error {
  readonly submittedAtMs: number;
  readonly requestKey?: string;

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

export interface AsyncJobSubmitOptions {
  requestKey?: string;
  onSubmitted?: (jobId: string) => void;
}

/** Submit one generic job and preserve the acceptance boundary for recovery. */
export async function submitAsyncJobTransport(
  transport: AsyncJobTransport,
  payload: Record<string, unknown>,
  options: AsyncJobSubmitOptions = {},
): Promise<AsyncJobSubmissionOutcome> {
  const submittedAtMs = Date.now();
  try {
    const { jobId } = await transport.submit(payload);
    if (typeof jobId !== "string" || jobId.length === 0) {
      // A successful HTTP response without a receipt cannot establish that
      // the remote service did not accept the job. Retrying here could charge
      // twice, so callers must reconcile by requestKey/provider lookup.
      return {
        state: "submission_unknown",
        submittedAtMs,
        ...(options.requestKey ? { requestKey: options.requestKey } : {}),
      };
    }
    // The receipt is the authoritative identity. A side-channel observer
    // failure must not turn an accepted remote job into a retryable outcome.
    try {
      options.onSubmitted?.(jobId);
    } catch {
      // The caller still receives the accepted job id and can persist it.
    }
    return { state: "accepted", jobId };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const httpStatus =
      error instanceof AsyncJobRejectedError
        ? error.httpStatus
        : Number(message.match(/^Submit failed \((\d+)\)/i)?.[1]);
    if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) {
      return { state: "failed", code: "provider_rejected", accepted: false, message };
    }
    // Generic transports do not expose a reliable HTTP acceptance bit. Keep
    // the result recoverable: callers with a request key can query before
    // deciding whether another submission is safe.
    return {
      state: "submission_unknown",
      submittedAtMs,
      ...(options.requestKey ? { requestKey: options.requestKey } : {}),
    };
  }
}

/** Poll a known remote job once; no submit is performed by this function. */
export async function pollAsyncJobTransport(
  transport: AsyncJobTransport,
  jobId: string,
): Promise<AsyncJobResult> {
  return transport.poll(jobId);
}

export interface RunAsyncJobOptions {
  signal?: AbortSignal;
  requestKey?: string;
  onSubmitted?: (jobId: string) => void;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60_000;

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
    if (
      error instanceof AsyncJobRejectedError ||
      /^Submit failed \(4\d\d\)/i.test(error instanceof Error ? error.message : String(error))
    ) {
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
  } catch {
    // Submission already returned a remote identity; observer failure cannot
    // erase it or make the caller submit a second job.
  }
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new Error("cancelled");
    await sleep(intervalMs);
    const result = await transport.poll(jobId);
    if (result.state === "succeeded") {
      if (!result.resultUrl) throw new Error("Provider reported success without a result URL");
      return result.resultUrl;
    }
    if (result.state === "failed") throw new Error(result.error ?? "generation failed");
  }
  throw new Error(`Generation timed out after ${Math.round(timeoutMs / 60_000)} minutes`);
}

/**
 * Resume polling after a process restart. The saved job id is the only input
 * needed; this function cannot accidentally create a duplicate remote job.
 */
export async function resumeAsyncJobTransport(
  transport: AsyncJobTransport,
  jobId: string,
  options: Omit<RunAsyncJobOptions, "onSubmitted"> = {},
): Promise<string> {
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) throw new Error("cancelled");
    await sleep(intervalMs);
    const result = await transport.poll(jobId);
    if (result.state === "succeeded") {
      if (!result.resultUrl) throw new Error("Provider reported success without a result URL");
      return result.resultUrl;
    }
    if (result.state === "failed") throw new Error(result.error ?? "generation failed");
  }
  throw new Error(`Generation timed out after ${Math.round(timeoutMs / 60_000)} minutes`);
}

export function createAsyncJobTransport(
  def: ProviderDef,
  config: ProviderConfig,
  fetchImpl: typeof fetch = fetch,
): AsyncJobTransport {
  const baseUrl = (config.inputValues.baseUrl || def.endpoints.baseUrl).replace(/\/$/, "");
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
      const jobId = (data.id ?? data.task_id ?? data.jobId) as string | undefined;
      if (typeof jobId !== "string" || jobId.length === 0)
        throw new Error("Submit response missing job id");
      return { jobId };
    },

    async poll(jobId) {
      const path = def.endpoints.pollPath.replace("{id}", encodeURIComponent(jobId));
      const res = await fetchImpl(baseUrl + path, { headers });
      if (!res.ok) return { state: "failed", error: `Poll failed (${res.status})` };
      const data = (await res.json()) as Record<string, unknown>;
      const status = String(data.status ?? data.state ?? "running").toLowerCase();
      if (["succeeded", "success", "completed", "done"].includes(status)) {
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
      return { state: "running" };
    },
  };
}
