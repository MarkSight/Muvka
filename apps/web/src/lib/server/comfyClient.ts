import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { materializeForProvider } from "@markartland/db";
import {
  type ComfyGraph,
  type ComfyOutputRef,
  type H3WeightDType,
  applyWorkflowInputs,
  comfyViewUrl,
  extractComfyOutput,
  inputContractFromComfy,
  probeComfyWorkflow,
  project,
} from "@markartland/providers";
import { type GenerationIntent, calculateVideoDimensions } from "@markartland/shared";
import { MAX_REFERENCE_MEDIA_BYTES } from "@markartland/shared";
import { resolveTrustedLocalFile } from "./localRefPolicy";
import { fetchWithOutboundPolicy } from "./outboundPolicy";
import { readResponseBytes } from "./resourceBudget";
import { runWithLocalEndpointLease } from "./schedulerPolicy";

/**
 * ComfyUI transport — the Node-only half (fs + multipart upload + HTTP). Drives
 * a registered API-format workflow on a running ComfyUI server: upload the
 * reference images, inject the engine's projected values at the auto-detected
 * nodes, queue the prompt, poll history, and return the result file URL.
 */

const POLL_INTERVAL_FAST_MS = 1500;
const POLL_INTERVAL_SLOW_MS = 3000;
const POLL_FAST_ROUNDS = 10;
// Remote H3 over Tailscale: a cold start alone is ~5 min before generation,
// so the default budget is 20 min (deploy guidance: >= 15 min); overridable.
const POLL_TIMEOUT_MS = Number(process.env.MARKARTLAND_COMFY_POLL_TIMEOUT_MS ?? 20 * 60_000);
/** Per-request ceiling: a submit/upload/poll request that gets no response in
 * this long is treated as a stuck connection and aborted — so a dead keep-alive
 * socket can never hang the (concurrency-1) ComfyUI pool forever. */
const REQUEST_TIMEOUT_MS = Number(process.env.MARKARTLAND_COMFY_REQUEST_TIMEOUT_MS ?? 30_000);
const H3_PIXEL_LIMIT_ENV = "MARKARTLAND_H3_MAX_PIXELS";
const H3_WEIGHT_DTYPE_ENV = "MARKARTLAND_H3_WEIGHT_DTYPE";
const H3_WEIGHT_DTYPES: ReadonlySet<H3WeightDType> = new Set([
  "default",
  "fp8_e4m3fn",
  "fp8_e4m3fn_fast",
  "fp8_e5m2",
]);

/**
 * Allow a server with a model already occupying most VRAM to select a smaller
 * H3 latent without weakening the workflow's own trained-area ceiling. The
 * default remains the detected workflow limit; the deployment can opt into a
 * lower cap through MARKARTLAND_H3_MAX_PIXELS.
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

/** Accept only ComfyUI's known H3 loader dtypes; invalid deployment values keep the workflow default. */
export function h3WeightDType(
  configuredValue = process.env[H3_WEIGHT_DTYPE_ENV],
): H3WeightDType | undefined {
  if (!configuredValue || !H3_WEIGHT_DTYPES.has(configuredValue as H3WeightDType)) {
    return undefined;
  }
  return configuredValue as H3WeightDType;
}
/** Transient connection failures (stale keep-alive socket, brief network blip)
 * are retried before the job is failed, so a healthy server is never reported
 * as "offline" over one flaky packet. */
const MAX_CONNECT_RETRIES = 2;

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/$/, "");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("cancelled");
}

/**
 * A connection-level failure reaching ComfyUI. Carries a clear, actionable
 * Chinese message that surfaces directly as the task failure reason — never the
 * cryptic undici "fetch failed". `cause` keeps the original error for logs.
 */
export class ComfyConnectionError extends Error {
  readonly code = "comfy_connection_error";

  constructor(baseUrl: string, cause: unknown) {
    super(
      `无法连接到生成服务（ComfyUI ${baseUrl}）：请检查服务是否在线、网络/Tailscale 连接是否正常，然后重试。`,
    );
    this.name = "ComfyConnectionError";
    (this as { cause?: unknown }).cause = cause;
  }
}

/** Undici surfaces connection-level failures as a generic TypeError("fetch
 * failed"); the real reason is in `.cause.code`. These are transient and worth
 * a retry — distinct from an HTTP error (which the caller handles via res.ok). */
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
 * Fetch a ComfyUI endpoint with a per-request timeout, cooperative cancellation,
 * and bounded retry on transient connection failures. Guarantees: (1) a request
 * is sent immediately and either responds, fails fast, or times out — it never
 * hangs the pool; (2) a flaky socket against a live server is retried, not
 * fatal; (3) a genuine connection failure throws a clear {@link ComfyConnectionError}.
 */
async function comfyFetch(
  baseUrl: string,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_CONNECT_RETRIES; attempt++) {
    throwIfAborted(signal);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetchWithOutboundPolicy(url, {
        purpose: "provider",
        init,
        signal: ctrl.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      // A genuine user/scheduler cancel is not a connection failure.
      if (signal?.aborted) throw new Error("cancelled");
      lastErr = err;
      // Our timeout fired (AbortError but the job signal is NOT aborted), or a
      // transient socket error — retry with small backoff, else surface clearly.
      const retryable =
        isTransientConnectionError(err) || (err instanceof Error && err.name === "AbortError");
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
 * Release H3's loaded weights after one job. H3 is serialized at the caller,
 * but its large model allocation can otherwise remain resident between jobs
 * until the next sampler allocation fails. Cleanup is best-effort: a cleanup
 * failure must never hide the generation result or its original error.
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

async function loadBytes(pathOrUrl: string): Promise<{ bytes: ArrayBuffer; name: string }> {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    // A reference image fetched over the network MUST be time-bounded — a
    // hanging download here blocks the worker before it ever reaches ComfyUI
    // (the job sits "running" while the remote never receives a request).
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
      throw new Error(
        `参考图下载失败或超时（${pathOrUrl}）：请检查该资源是否可访问。${err instanceof Error ? err.message : ""}`,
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

/** Upload one image to ComfyUI's input store; returns the name LoadImage expects. */
async function uploadImage(
  baseUrl: string,
  pathOrUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const { bytes, name } = await loadBytes(pathOrUrl);
  throwIfAborted(signal);
  const form = new FormData();
  form.append("image", new Blob([bytes]), name);
  form.append("overwrite", "true");
  // The job's cancellation signal is deliberately NOT attached to the multipart
  // upload (aborting mid-stream corrupts the body — regression 1c1ec45); job
  // cancellation is enforced by the throwIfAborted checkpoints around it.
  // We DO pass a timeout-only signal (via comfyFetch with no job signal) so a
  // hung upload can't block the worker before it reaches /prompt — bounded
  // send, not an indefinite "running" with the remote receiving nothing.
  const res = await comfyFetch(
    baseUrl,
    `${trimBase(baseUrl)}/upload/image`,
    { method: "POST", body: form },
    undefined,
  );
  throwIfAborted(signal);
  if (!res.ok) throw new Error(`ComfyUI image upload failed (${res.status})`);
  const data = (await res.json()) as { name?: string; subfolder?: string };
  throwIfAborted(signal);
  if (!data.name) throw new Error("ComfyUI upload returned no name");
  return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

async function queuePrompt(
  baseUrl: string,
  graph: ComfyGraph,
  clientId: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const res = await comfyFetch(
    baseUrl,
    `${trimBase(baseUrl)}/prompt`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
    },
    signal,
  );
  if (!res.ok)
    throw new Error(`ComfyUI rejected the workflow (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as { prompt_id?: string; node_errors?: Record<string, unknown> };
  if (data.node_errors && Object.keys(data.node_errors).length > 0) {
    throw new Error(
      `ComfyUI reported node errors: ${JSON.stringify(data.node_errors).slice(0, 300)}`,
    );
  }
  if (!data.prompt_id) throw new Error("ComfyUI did not return a prompt id");
  return data.prompt_id;
}

type ComfyHistoryEntry = {
  status?: {
    status_str?: string;
    messages?: unknown[];
  };
};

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

async function pollHistory(
  baseUrl: string,
  promptId: string,
  outputNodeId?: string,
  signal?: AbortSignal,
): Promise<ComfyOutputRef> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let round = 0;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const interval = round < POLL_FAST_ROUNDS ? POLL_INTERVAL_FAST_MS : POLL_INTERVAL_SLOW_MS;
    await new Promise((r) => setTimeout(r, interval));
    round += 1;
    // A transient connection blip while the job is still generating must NOT
    // fail the job — keep polling until the deadline. comfyFetch already
    // retries within one poll; a final connection error just skips this tick.
    let res: Response;
    try {
      res = await comfyFetch(
        baseUrl,
        `${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`,
        {},
        signal,
      );
    } catch (err) {
      if (signal?.aborted) throw err; // genuine cancel
      continue; // transient connection error mid-generation → retry next tick
    }
    if (!res.ok) continue;
    const history = (await res.json()) as Record<string, unknown>;
    const entry = history[promptId] as ComfyHistoryEntry | undefined;
    if (!entry) continue;
    if (entry.status?.status_str === "error") throw new Error(comfyExecutionFailure(entry));
    const ref = extractComfyOutput(history, promptId, outputNodeId);
    if (ref) return ref;
  }
  throw new Error(
    "ComfyUI 生成超时：长时间未返回结果，已释放生成槽位，请重试或检查 ComfyUI 任务队列。",
  );
}

/**
 * Run a registered ComfyUI workflow for one generation. Projects the intent
 * onto the workflow's detected capacity (so reference count is capped to the
 * number of LoadImage nodes), then executes it.
 */
export async function runComfyJob(
  baseUrl: string,
  workflowJson: string,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onSubmitted?: (promptId: string) => void,
): Promise<string> {
  return runWithLocalEndpointLease("comfyui", () =>
    runComfyJobInternal(baseUrl, workflowJson, intent, signal, onSubmitted),
  );
}

async function runComfyJobInternal(
  baseUrl: string,
  workflowJson: string,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onSubmitted?: (promptId: string) => void,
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
  // A workflow that names its keyframe inputs keeps first/last-frame roles; one
  // that exposes only N generic loaders gets them folded into identity refs.
  // MiniMax H3 names its keyframe edges, so it takes the first branch.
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
    const needed =
      mapping.imagePaths.length + (mapping.linkSlots ?? []).filter((slot) => slot.required).length;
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

  // ── MiniMax H3 edge inputs ───────────────────────────────────────────────
  // H3 takes reference images/clips/soundtracks as graph EDGES, so each
  // uploaded file is attached to one named slot rather than filling a list.
  const h3Slots = mapping.linkSlots ?? [];
  const fieldsFor = (predicate: (role: string, kind: string) => boolean): string[] =>
    h3Slots.filter((slot) => predicate(slot.role, slot.kind)).map((slot) => slot.field);
  const refImageFields = fieldsFor((role, kind) => role === "identity_ref" && kind === "image");
  const motionFields = fieldsFor((role) => role === "motion_video");
  const h3AudioFields = fieldsFor((_role, kind) => kind === "audio");
  const frameFields = fieldsFor((role) => role === "first_frame" || role === "last_frame");

  const linkValues: Record<string, string[]> = {};
  /** Upload the i-th item of `values` into the i-th slot of `fields`. */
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
    // Identity references first, then style references — both live in the same
    // ref_image_N slots, capped by how many the model actually accepts.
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

  // Audio-driven (lipsync) clips, when the workflow declares a LoadAudio input
  // and the request actually supplies one. ComfyUI stores all uploads in its
  // input/ dir, so the image-upload transport serves audio too. On an H3 graph
  // `audio` already means the omni-reference soundtrack, so the classic slot
  // (renamed to avoid the clash) is the one used here.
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

  // Replace the sample workflow's placeholder pixel size with the project's
  // ratio + resolution, so output matches the rest of the project.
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
    // D-005: the intent's frozen seed (or a fresh one for legacy direct
    // intents) lands in every sampler input — user-specified seeds execute
    // exactly, and replays of one request stay reproducible.
    seed: intent.seed ?? Math.floor(Math.random() * 2_147_483_647),
    frameRatePolicy: intent.frameRatePolicy ?? undefined,
  });

  const clientId = crypto.randomUUID();
  const promptId = await queuePrompt(baseUrl, submitGraph, clientId, signal);
  onSubmitted?.(promptId);
  try {
    const ref = await pollHistory(baseUrl, promptId, mapping.outputNodeId, signal);
    return comfyViewUrl(baseUrl, ref);
  } finally {
    if (mapping.h3Task) await releaseH3Memory(baseUrl);
  }
}

export async function pollComfyJobResult(
  baseUrl: string,
  workflowJson: string,
  promptId: string,
  signal?: AbortSignal,
): Promise<{ state: "running" | "succeeded" | "failed"; resultUrl?: string; error?: string }> {
  return runWithLocalEndpointLease("comfyui", () =>
    pollComfyJobResultInternal(baseUrl, workflowJson, promptId, signal),
  );
}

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
    return { state: "running" }; // transient connection error → still in flight, retry later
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
