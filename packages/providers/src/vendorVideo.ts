import type { ProviderConfig, ProviderDef } from "@markartland/shared";

/**
 * First-party per-vendor video transports. Each matches one provider's exact
 * latest request/response shape (Seedance / Hailuo / Vidu / Wan). These are
 * shipped IN this repo — not user-supplied code — so the sandbox principle (no
 * vendor-executed code) holds while still meeting each API's strict format.
 *
 * Image inputs arrive already resolved to a base64 data URL or a public URL by
 * the caller; this layer is pure HTTP and never touches the filesystem/db.
 */

export type VendorVideoTransport =
  | "seedance_ark"
  | "minimax_video"
  | "vidu_video"
  | "dashscope_video";

export interface VideoJobParams {
  modelName: string;
  prompt: string;
  /** suppression prompt (visual-bible negative template); omitted when empty. */
  negativePrompt?: string;
  /** ordered image inputs (base64 data URL or public URL) */
  firstFrame?: string;
  lastFrame?: string;
  /** ordered Hailuo H3 reference images with an explicit visual duty */
  referenceImages?: { url: string; role: string }[];
  durationSec: number;
  /** model-native resolution token, e.g. "720p" / "768P" / "1080P" */
  resolution: string;
  /** e.g. "16:9" */
  aspect: string;
  generateAudio: boolean;
}

export interface VendorJobDeps {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onSubmitted?: (jobId: string) => void;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface VendorPollResult {
  state: "running" | "succeeded" | "failed" | "cancelled" | "expired";
  resultUrl?: string;
  error?: string;
}

const DEFAULT_POLL_INTERVAL = 5000;
const DEFAULT_POLL_BACKOFF = 1.5;
const DEFAULT_POLL_MAX_INTERVAL = 15_000;
const DEFAULT_POLL_TIMEOUT = 8 * 60_000;

interface Resolved {
  baseUrl: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  onSubmitted?: (jobId: string) => void;
  sleep: (ms: number) => Promise<void>;
  intervalMs: number;
  timeoutMs: number;
}

function resolve(def: ProviderDef, config: ProviderConfig, deps: VendorJobDeps): Resolved {
  const baseUrl = (config.inputValues.baseUrl || def.endpoints.baseUrl).replace(/\/+$/, "");
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  return {
    baseUrl,
    apiKey: (config.inputValues.apiKey ?? "").replace(/^Bearer\s+/i, "").trim(),
    fetchImpl: deps.fetchImpl ?? fetch,
    signal: deps.signal,
    onSubmitted: deps.onSubmitted,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    intervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL,
    timeoutMs: deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT,
  };
}

/** Generic poll loop with progressive backoff: call `step` until it returns a url or throws. */
async function pollUntil(
  r: Resolved,
  step: () => Promise<{ done: boolean; url?: string; error?: string }>,
): Promise<string> {
  const deadline = Date.now() + r.timeoutMs;
  let interval = r.intervalMs;
  while (Date.now() < deadline) {
    if (r.signal?.aborted) throw new Error("cancelled");
    await r.sleep(interval);
    interval = Math.min(interval * DEFAULT_POLL_BACKOFF, DEFAULT_POLL_MAX_INTERVAL);
    const res = await step();
    if (res.error) throw new Error(res.error);
    if (res.done) {
      if (!res.url) throw new Error("generation succeeded but no video URL was returned");
      return res.url;
    }
  }
  throw new Error("video generation timed out");
}

async function postJson(
  r: Resolved,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await r.fetchImpl(r.baseUrl + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`submit failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

async function getJson(
  r: Resolved,
  path: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await r.fetchImpl(r.baseUrl + path, { headers });
  if (!res.ok) throw new Error(`poll failed (${res.status})`);
  return (await res.json()) as Record<string, unknown>;
}

const obj = (v: unknown): Record<string, unknown> => (v as Record<string, unknown>) ?? {};
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

// ── Seedance (Volcengine Ark) ─────────────────────────────────────────────
// POST /contents/generations/tasks { model, content:[…], ratio, duration,
// resolution, generate_audio } → { id }; GET …/tasks/{id} → { status,
// content:{ video_url } }. Bearer auth.
export function buildSeedanceBody(p: VideoJobParams): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  if (p.prompt) content.push({ type: "text", text: p.prompt });
  if (p.firstFrame)
    content.push({ type: "image_url", image_url: { url: p.firstFrame }, role: "first_frame" });
  if (p.lastFrame)
    content.push({ type: "image_url", image_url: { url: p.lastFrame }, role: "last_frame" });
  return {
    model: p.modelName,
    content,
    ratio: p.aspect,
    duration: p.durationSec,
    resolution: p.resolution,
    generate_audio: p.generateAudio,
    watermark: false,
    ...(p.negativePrompt ? { negative_prompt: p.negativePrompt } : {}),
  };
}

async function runSeedance(r: Resolved, p: VideoJobParams): Promise<string> {
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const created = await postJson(r, "/contents/generations/tasks", buildSeedanceBody(p), headers);
  const id = str(created.id);
  if (!id) throw new Error("Seedance: submit returned no task id");
  r.onSubmitted?.(id);
  return pollUntil(r, async () => {
    const t = await getJson(r, `/contents/generations/tasks/${encodeURIComponent(id)}`, headers);
    const status = str(t.status);
    if (status === "succeeded") return { done: true, url: str(obj(t.content).video_url) };
    if (status === "failed" || status === "expired" || status === "cancelled")
      return { done: true, error: str(obj(t.error).message) ?? `Seedance task ${status}` };
    return { done: false };
  });
}

/**
 * D-013: fold the optional composition-reference bitmap (D-012) into the
 * existing Hailuo H3 reference-image gradient as one more slot. Absent
 * bitmap → returns `referenceImages` unchanged (same order, same entries) —
 * gradient behavior is identical to before this function existed. Never
 * mutates its input, never touches the vendor's request-building or the
 * ComfyUI workflow files (B4) — this is purely a caller-facing gradient
 * assembly helper, not called from any pipeline yet (see F04-001).
 */
export function withBlockingCompositionReference(
  referenceImages: { url: string; role: string }[],
  blockingLayoutUrl?: string | null,
): { url: string; role: string }[] {
  if (!blockingLayoutUrl) return referenceImages;
  return [...referenceImages, { url: blockingLayoutUrl, role: "composition_reference" }];
}

// ── Hailuo (MiniMax) ──────────────────────────────────────────────────────
// POST /v1/video_generation { model, prompt, duration, resolution,
// first_frame_image, last_frame_image } → { task_id, base_resp };
// GET /v1/query/video_generation?task_id= → { status, file_id }; then
// GET /v1/files/retrieve?file_id= → { file:{ download_url } }. Bearer auth.
export function buildHailuoBody(p: VideoJobParams): Record<string, unknown> {
  if (p.modelName === "MiniMax-Hailuo-H3") {
    return {
      model: p.modelName,
      prompt: p.prompt,
      duration: p.durationSec,
      resolution: p.resolution,
      aspect_ratio: p.aspect,
      reference_images: (p.referenceImages ?? []).slice(0, 9),
      prompt_optimizer: true,
      aigc_watermark: false,
    };
  }

  const body: Record<string, unknown> = {
    model: p.modelName,
    prompt: p.prompt,
    duration: p.durationSec,
    resolution: p.resolution,
    prompt_optimizer: true,
    aigc_watermark: false,
  };
  if (p.firstFrame) body.first_frame_image = p.firstFrame;
  if (p.lastFrame) body.last_frame_image = p.lastFrame;
  return body;
}

async function runHailuo(r: Resolved, p: VideoJobParams): Promise<string> {
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const created = await postJson(r, "/v1/video_generation", buildHailuoBody(p), headers);
  if (Number(obj(created.base_resp).status_code) !== 0)
    throw new Error(`Hailuo: ${str(obj(created.base_resp).status_msg) ?? "submit failed"}`);
  const taskId = str(created.task_id);
  if (!taskId) throw new Error("Hailuo: submit returned no task id");
  r.onSubmitted?.(taskId);
  const fileId = await pollUntil(r, async () => {
    const t = await getJson(
      r,
      `/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`,
      headers,
    );
    const status = str(t.status);
    if (status === "Success") return { done: true, url: str(t.file_id) };
    if (status === "Fail") return { done: true, error: "Hailuo: video generation failed" };
    return { done: false };
  });
  // file_id → download URL
  const file = await getJson(
    r,
    `/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
    headers,
  );
  const url = str(obj(file.file).download_url);
  if (!url) throw new Error("Hailuo: file retrieve returned no download URL");
  return url;
}

// ── Vidu ──────────────────────────────────────────────────────────────────
// POST /{text2video|img2video|start-end2video} { model, prompt, images,
// duration, resolution, aspect_ratio } → { task_id }; GET /tasks/{id}/creations
// → { state, creations:[{ url }] }. Auth: "Token {key}".
export function buildViduRequest(p: VideoJobParams): {
  path: string;
  body: Record<string, unknown>;
} {
  const images = [p.firstFrame, p.lastFrame].filter((x): x is string => !!x);
  const path =
    images.length >= 2 ? "/start-end2video" : images.length === 1 ? "/img2video" : "/text2video";
  const body: Record<string, unknown> = {
    model: p.modelName,
    prompt: p.prompt,
    duration: p.durationSec,
    resolution: p.resolution,
    aspect_ratio: p.aspect,
  };
  if (p.negativePrompt) body.negative_prompt = p.negativePrompt;
  if (images.length > 0) body.images = images;
  return { path, body };
}

async function runVidu(r: Resolved, p: VideoJobParams): Promise<string> {
  const headers = { Authorization: `Token ${r.apiKey}` };
  const { path, body } = buildViduRequest(p);
  const created = await postJson(r, path, body, headers);
  const id = str(created.task_id);
  if (!id) throw new Error("Vidu: submit returned no task id");
  r.onSubmitted?.(id);
  return pollUntil(r, async () => {
    const t = await getJson(r, `/tasks/${encodeURIComponent(id)}/creations`, headers);
    const state = str(t.state);
    if (state === "success") {
      const creations = Array.isArray(t.creations) ? t.creations : [];
      return { done: true, url: str(obj(creations[0]).url) };
    }
    if (state === "failed") return { done: true, error: "Vidu: video generation failed" };
    return { done: false };
  });
}

// ── Wan 2.7 (Alibaba DashScope) ───────────────────────────────────────────
// POST /services/aigc/video-generation/video-synthesis (header
// X-DashScope-Async: enable) { model, input:{ prompt, img_url, … },
// parameters:{ resolution, duration } } → { output:{ task_id } };
// GET /tasks/{id} → { output:{ task_status, video_url } }. Bearer auth.
export function buildWanBody(p: VideoJobParams): Record<string, unknown> {
  const input: Record<string, unknown> = { prompt: p.prompt };
  if (p.firstFrame && p.lastFrame) {
    input.first_frame_url = p.firstFrame;
    input.last_frame_url = p.lastFrame;
  } else if (p.firstFrame) {
    input.img_url = p.firstFrame;
  }
  return {
    model: p.modelName,
    input,
    parameters: {
      resolution: p.resolution,
      duration: p.durationSec,
      ...(p.negativePrompt ? { negative_prompt: p.negativePrompt } : {}),
    },
  };
}

async function runWan(r: Resolved, p: VideoJobParams): Promise<string> {
  const created = await postJson(
    r,
    "/services/aigc/video-generation/video-synthesis",
    buildWanBody(p),
    { Authorization: `Bearer ${r.apiKey}`, "X-DashScope-Async": "enable" },
  );
  const id = str(obj(created.output).task_id);
  if (!id) throw new Error("Wan: submit returned no task id");
  r.onSubmitted?.(id);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  return pollUntil(r, async () => {
    const t = await getJson(r, `/tasks/${encodeURIComponent(id)}`, headers);
    const status = str(obj(t.output).task_status);
    if (status === "SUCCEEDED") return { done: true, url: str(obj(t.output).video_url) };
    if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN")
      return { done: true, error: str(obj(t.output).message) ?? `Wan task ${status}` };
    return { done: false };
  });
}

const RUNNERS: Record<VendorVideoTransport, (r: Resolved, p: VideoJobParams) => Promise<string>> = {
  seedance_ark: runSeedance,
  minimax_video: runHailuo,
  vidu_video: runVidu,
  dashscope_video: runWan,
};

async function pollSeedance(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/contents/generations/tasks/${encodeURIComponent(id)}`, {
    Authorization: `Bearer ${r.apiKey}`,
  });
  const status = str(t.status);
  if (status === "succeeded") {
    return { state: "succeeded", resultUrl: str(obj(t.content).video_url) };
  }
  if (status === "failed") {
    return { state: "failed", error: str(obj(t.error).message) ?? "Seedance task failed" };
  }
  if (status === "expired") return { state: "expired", error: "Seedance task expired" };
  if (status === "cancelled") return { state: "cancelled", error: "Seedance task cancelled" };
  return { state: "running" };
}

async function pollHailuo(r: Resolved, taskId: string): Promise<VendorPollResult> {
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const t = await getJson(
    r,
    `/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`,
    headers,
  );
  const status = str(t.status);
  if (status === "Success") {
    const fileId = str(t.file_id);
    if (!fileId) return { state: "failed", error: "Hailuo: success returned no file id" };
    const file = await getJson(
      r,
      `/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
      headers,
    );
    return { state: "succeeded", resultUrl: str(obj(file.file).download_url) };
  }
  if (status === "Fail") return { state: "failed", error: "Hailuo: video generation failed" };
  return { state: "running" };
}

async function pollVidu(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/tasks/${encodeURIComponent(id)}/creations`, {
    Authorization: `Token ${r.apiKey}`,
  });
  const state = str(t.state);
  if (state === "success") {
    const creations = Array.isArray(t.creations) ? t.creations : [];
    return { state: "succeeded", resultUrl: str(obj(creations[0]).url) };
  }
  if (state === "failed") return { state: "failed", error: "Vidu: video generation failed" };
  return { state: "running" };
}

async function pollWan(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/tasks/${encodeURIComponent(id)}`, {
    Authorization: `Bearer ${r.apiKey}`,
  });
  const status = str(obj(t.output).task_status);
  if (status === "SUCCEEDED")
    return { state: "succeeded", resultUrl: str(obj(t.output).video_url) };
  if (status === "FAILED") {
    return { state: "failed", error: str(obj(t.output).message) ?? "Wan task failed" };
  }
  if (status === "CANCELED") return { state: "cancelled", error: "Wan task cancelled" };
  if (status === "UNKNOWN") return { state: "expired", error: "Wan task status unknown" };
  return { state: "running" };
}

const POLLERS: Record<
  VendorVideoTransport,
  (r: Resolved, remoteJobId: string) => Promise<VendorPollResult>
> = {
  seedance_ark: pollSeedance,
  minimax_video: pollHailuo,
  vidu_video: pollVidu,
  dashscope_video: pollWan,
};

export function isVendorVideoTransport(t: string): t is VendorVideoTransport {
  return t in RUNNERS;
}

/** Run one video job against the named vendor transport; returns a result URL. */
export function runVendorVideoJob(
  transport: VendorVideoTransport,
  def: ProviderDef,
  config: ProviderConfig,
  params: VideoJobParams,
  deps: VendorJobDeps = {},
): Promise<string> {
  return RUNNERS[transport](resolve(def, config, deps), params);
}

/** Poll an already-submitted vendor video job by remote id without re-submitting. */
export function pollVendorVideoJob(
  transport: VendorVideoTransport,
  def: ProviderDef,
  config: ProviderConfig,
  remoteJobId: string,
  deps: Pick<VendorJobDeps, "fetchImpl" | "signal"> = {},
): Promise<VendorPollResult> {
  return POLLERS[transport](resolve(def, config, deps), remoteJobId);
}
