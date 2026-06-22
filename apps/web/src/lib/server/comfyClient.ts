import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { materializeForProvider } from "@markartland/db";
import {
  type ComfyGraph,
  type ComfyOutputRef,
  analyzeComfyWorkflow,
  applyWorkflowInputs,
  comfyViewUrl,
  extractComfyOutput,
  inputContractFromComfy,
  project,
} from "@markartland/providers";
import { type GenerationIntent, calculateVideoDimensions } from "@markartland/shared";

/**
 * ComfyUI transport — the Node-only half (fs + multipart upload + HTTP). Drives
 * a registered API-format workflow on a running ComfyUI server: upload the
 * reference images, inject the engine's projected values at the auto-detected
 * nodes, queue the prompt, poll history, and return the result file URL.
 */

const POLL_INTERVAL_MS = 2000;
const POLL_TIMEOUT_MS = 10 * 60_000;

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/$/, "");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("cancelled");
}

async function loadBytes(pathOrUrl: string): Promise<{ bytes: ArrayBuffer; name: string }> {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    const res = await fetch(pathOrUrl);
    if (!res.ok) throw new Error(`Could not fetch reference image (${res.status})`);
    const name = basename(new URL(pathOrUrl).pathname) || "ref.png";
    return { bytes: await res.arrayBuffer(), name };
  }
  const fullPath = materializeForProvider(pathOrUrl);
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
  const res = await fetch(`${trimBase(baseUrl)}/upload/image`, {
    method: "POST",
    body: form,
  });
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
  const res = await fetch(`${trimBase(baseUrl)}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: graph, client_id: clientId }),
    signal,
  });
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

async function pollHistory(
  baseUrl: string,
  promptId: string,
  outputNodeId?: string,
  signal?: AbortSignal,
): Promise<ComfyOutputRef> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const res = await fetch(`${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`, {
      signal,
    });
    if (!res.ok) continue;
    const history = (await res.json()) as Record<string, unknown>;
    const entry = history[promptId] as { status?: { status_str?: string } } | undefined;
    if (!entry) continue;
    if (entry.status?.status_str === "error") throw new Error("ComfyUI generation failed");
    const ref = extractComfyOutput(history, promptId, outputNodeId);
    if (ref) return ref;
  }
  throw new Error("ComfyUI generation timed out");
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
  if (!baseUrl) throw new Error("ComfyUI base URL is not configured");
  let graph: ComfyGraph;
  try {
    graph = JSON.parse(workflowJson) as ComfyGraph;
  } catch {
    throw new Error("Stored ComfyUI workflow is not valid JSON");
  }
  const mapping = analyzeComfyWorkflow(graph);
  const projection = project(intent, inputContractFromComfy(mapping));
  if (!projection.feasible) {
    const needed = mapping.imagePaths.length;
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

  const localImages = (projection.payload.images as string[] | undefined) ?? [];
  const imageNames: string[] = [];
  for (const path of localImages) {
    imageNames.push(await uploadImage(baseUrl, path, signal));
    throwIfAborted(signal);
  }

  // Audio-driven (lipsync) clips, when the workflow declares a LoadAudio input
  // and the request actually supplies one. ComfyUI stores all uploads in its
  // input/ dir, so the image-upload transport serves audio too.
  const localAudio = (projection.payload.audio as string[] | undefined) ?? [];
  const audioNames: string[] = [];
  for (const path of localAudio) {
    audioNames.push(await uploadImage(baseUrl, path, signal));
    throwIfAborted(signal);
  }

  // Replace the sample workflow's placeholder pixel size with the project's
  // ratio + resolution, so output matches the rest of the project.
  const { width, height } = calculateVideoDimensions(intent.aspect, intent.resolution);

  const submitGraph = applyWorkflowInputs(graph, mapping, {
    prompt: String(projection.payload.prompt ?? ""),
    negativePrompt: String(projection.payload.negative ?? ""),
    imageNames,
    audioNames,
    width,
    height,
    durationSec:
      typeof projection.payload.duration === "number"
        ? projection.payload.duration
        : (intent.durationSec ?? undefined),
    seed: Math.floor(Math.random() * 2_147_483_647),
  });

  const clientId = crypto.randomUUID();
  const promptId = await queuePrompt(baseUrl, submitGraph, clientId, signal);
  onSubmitted?.(promptId);
  const ref = await pollHistory(baseUrl, promptId, mapping.outputNodeId, signal);
  return comfyViewUrl(baseUrl, ref);
}

export async function pollComfyJobResult(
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
  const mapping = analyzeComfyWorkflow(graph);
  throwIfAborted(signal);
  const res = await fetch(`${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`, {
    signal,
  });
  if (!res.ok) return { state: "running" };
  const history = (await res.json()) as Record<string, unknown>;
  const entry = history[promptId] as { status?: { status_str?: string } } | undefined;
  if (!entry) return { state: "running" };
  if (entry.status?.status_str === "error") {
    return { state: "failed", error: "ComfyUI generation failed" };
  }
  const ref = extractComfyOutput(history, promptId, mapping.outputNodeId);
  if (!ref) return { state: "running" };
  return { state: "succeeded", resultUrl: comfyViewUrl(baseUrl, ref) };
}
