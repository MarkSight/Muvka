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
