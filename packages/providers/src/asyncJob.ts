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
}

export interface AsyncJobTransport {
  submit(payload: Record<string, unknown>): Promise<{ jobId: string }>;
  poll(jobId: string): Promise<AsyncJobResult>;
}

export interface RunAsyncJobOptions {
  signal?: AbortSignal;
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
  const { jobId } = await transport.submit(payload);
  options.onSubmitted?.(jobId);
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
      if (!res.ok) throw new Error(`Submit failed (${res.status}): ${await res.text()}`);
      const data = (await res.json()) as Record<string, unknown>;
      const jobId = (data.id ?? data.task_id ?? data.jobId) as string | undefined;
      if (!jobId) throw new Error("Submit response missing job id");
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
