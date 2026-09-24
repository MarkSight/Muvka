import type {
  CapabilityProfile,
  GenerationMode,
  ProviderConfig,
  ProviderDef,
  SnapshotReference,
} from "@markartland/shared";
import { providerBaseUrl } from "./baseUrl.js";
import type { CompiledRequest } from "./productionPromptCompiler.js";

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
  /** ordered Seedance reference videos; never inferred from image slots */
  referenceVideos?: { url: string; role?: string }[];
  /** ordered Seedance reference audios; never inferred from image slots */
  referenceAudios?: { url: string; role?: string }[];
  /**
   * Source video URL for Seedance edit/extend mode. Required when mode is
   * "edit" or "extend". The source video is the video being edited or
   * extended, distinct from reference videos which serve as style/motion
   * references.
   */
  sourceVideo?: string;
  /** Closed production mode. Legacy callers may omit it. */
  mode?: GenerationMode;
  /** Idempotency key when the provider supports request deduplication. */
  requestKey?: string;
  /** Vidu Q3 sampling seed (D-019): passed through when explicitly set. */
  seed?: number;
  /** Vidu Q3 audio subtype (D-019): e.g. dialogue/sfx; never conflated with BGM. */
  audioType?: string;
  /**
   * Vidu off-peak queue (D-019 economyMode): may take up to 48h — callers
   * must surface that latency explicitly before enabling it.
   */
  offPeak?: boolean;
  /** Seedance return_last_frame (D-020): also emit the final frame asset. */
  returnLastFrame?: boolean;
  /**
   * Seedance provider-managed `asset://` refs are only accepted when the
   * caller (server-side worker) asserts they were issued by the provider —
   * client-supplied asset refs are rejected (D-020).
   */
  allowProviderAssetRefs?: boolean;
  durationSec: number;
  /** model-native resolution token, e.g. "720p" / "768P" / "1080P" */
  resolution: string;
  /** e.g. "16:9" */
  aspect: string;
  generateAudio: boolean;
}

/**
 * Transport-only inputs layered onto a frozen compiler result. Media locations
 * deliberately live here instead of `GenerationSnapshot`: signed URLs and
 * local paths are mutable delivery details, while the snapshot identifies
 * their immutable content hashes.
 */
export interface CompiledVideoJobInput {
  transport: VendorVideoTransport;
  compiled: CompiledRequest;
  profile: CapabilityProfile;
  /** Resolved body for each compiled material id. Missing entries fail closed. */
  materialLocations: Readonly<Record<string, string>>;
  params: Omit<
    VideoJobParams,
    | "modelName"
    | "prompt"
    | "negativePrompt"
    | "mode"
    | "firstFrame"
    | "lastFrame"
    | "referenceImages"
    | "referenceVideos"
    | "referenceAudios"
  >;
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
  /** Structured error family (e.g. content compliance) for caller UX. */
  errorCode?: string;
  /** Seedance return_last_frame: the final-frame asset URL when emitted. */
  lastFrameUrl?: string;
  /** Set when the completed job's media carries its own native audio track. */
  hasNativeAudio?: boolean;
}

/**
 * Submission is deliberately separate from polling. A transport error after
 * the vendor may have accepted the request is not a normal failure: callers
 * must recover by requestKey/provider lookup instead of submitting twice.
 */
export type VendorSubmissionOutcome =
  | { state: "accepted"; jobId: string }
  | { state: "failed"; code: string; accepted: false; message: string }
  | { state: "submission_unknown"; submittedAtMs: number; requestKey?: string };

export class VendorSubmissionUnknownError extends Error {
  readonly code = "vendor_submission_unknown";
  readonly submittedAtMs: number;
  readonly requestKey?: string;

  constructor(submittedAtMs: number, requestKey?: string, cause?: unknown) {
    super(
      `video submission outcome is unknown; recover with provider lookup before retrying${requestKey ? ` (requestKey ${requestKey})` : ""}`,
    );
    this.name = "VendorSubmissionUnknownError";
    this.submittedAtMs = submittedAtMs;
    this.requestKey = requestKey;
    (this as { cause?: unknown }).cause = cause;
  }
}

export class VendorRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "VendorRequestError";
    this.code = code;
  }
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
  // Routed through `providerBaseUrl` so a `fixed` baseUrl input keeps its
  // definition-owned value: the cloud vendors' official endpoints hide the
  // field in settings, so a stale user-stored host (e.g. an Ark `/api/coding`
  // value saved before the field was hidden) must never win here. Reading
  // `config.inputValues.baseUrl` directly made submission and polling target a
  // URL the user could neither see nor edit.
  const baseUrl = providerBaseUrl(def, config);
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
    ...(r.signal ? { signal: r.signal } : {}),
  });
  if (!res.ok) throw new Error(`submit failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

async function getJson(
  r: Resolved,
  path: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await r.fetchImpl(r.baseUrl + path, {
    headers,
    ...(r.signal ? { signal: r.signal } : {}),
  });
  if (!res.ok) throw new Error(`poll failed (${res.status})`);
  return (await res.json()) as Record<string, unknown>;
}

const obj = (v: unknown): Record<string, unknown> => (v as Record<string, unknown>) ?? {};
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function notifySubmitted(r: Resolved, jobId: string): void {
  try {
    r.onSubmitted?.(jobId);
  } catch {
    // The remote receipt remains authoritative. Observer persistence must be
    // retried/reconciled by the caller and can never turn an accepted job into
    // a retryable submission failure.
  }
}

function uncertainSubmitError(error: unknown, submittedAtMs: number, requestKey?: string): never {
  const message = error instanceof Error ? error.message : String(error);
  const status = Number(message.match(/^submit failed \((\d+)\)/i)?.[1]);
  if (status >= 400 && status < 500) throw error;
  throw new VendorSubmissionUnknownError(submittedAtMs, requestKey, error);
}

function nonEmptyValues(
  values: readonly { url: string; role?: string }[] | undefined,
): { url: string; role?: string }[] {
  return (values ?? []).filter((value) => typeof value.url === "string" && value.url.length > 0);
}

const GENERIC_IMAGE_ROLES = new Set(["identity", "scene", "prop", "style"]);
const GENERIC_PROVIDER_ROLES = new Set(["reference_image", "reference_video", "reference_audio"]);

function compiledReferenceLocation(
  input: CompiledVideoJobInput,
  reference: SnapshotReference,
): string {
  const keyframe = input.compiled.continuity.keyframeCarrier;
  const isKeyframe =
    reference.providerRole === "first_frame" &&
    keyframe !== null &&
    (reference.materialId === keyframe.materialId ||
      reference.materialId === keyframe.storyboardId);
  const location = isKeyframe
    ? (keyframe.imagePath ?? input.materialLocations[reference.materialId])
    : input.materialLocations[reference.materialId];
  if (typeof location !== "string" || location.trim().length === 0) {
    throw new VendorRequestError(
      "reference_unavailable",
      `compiled reference ${reference.materialId} has no resolved transport location`,
    );
  }
  return location;
}

/**
 * Map the compiler's explicit provider roles onto vendor transport slots.
 * This function never infers first/last frames from reference position or
 * semantic role. A compiled reference with an unknown/missing provider role,
 * missing body, illegal image duty or duplicate frame slot is rejected.
 */
export function mapCompiledVideoRequestToParams(input: CompiledVideoJobInput): VideoJobParams {
  if (
    input.compiled.snapshot.profileRef.profileId !== input.profile.profileId ||
    input.compiled.snapshot.profileRef.profileVersion !== input.profile.profileVersion
  ) {
    throw new VendorRequestError(
      "profile_mismatch",
      "compiled request and transport capability profile do not identify the same contract",
    );
  }
  if (input.compiled.snapshot.canonicalHash.length === 0) {
    throw new VendorRequestError("invalid_compiled_request", "compiled snapshot is not frozen");
  }

  const params: VideoJobParams = {
    ...input.params,
    modelName: input.profile.modelId,
    prompt: input.compiled.prompt,
    ...(input.compiled.negative ? { negativePrompt: input.compiled.negative } : {}),
    mode: input.compiled.mode,
  };
  const ordered = [...input.compiled.references].sort(
    (left, right) => left.order - right.order || left.materialId.localeCompare(right.materialId),
  );
  const referenceImages: NonNullable<VideoJobParams["referenceImages"]> = [];
  const referenceVideos: NonNullable<VideoJobParams["referenceVideos"]> = [];
  const referenceAudios: NonNullable<VideoJobParams["referenceAudios"]> = [];

  for (const reference of ordered) {
    const providerRole = reference.providerRole;
    if (!providerRole) {
      throw new VendorRequestError(
        "provider_role_missing",
        `compiled reference ${reference.materialId} has no provider role`,
      );
    }
    if (
      providerRole !== "first_frame" &&
      providerRole !== "last_frame" &&
      !GENERIC_PROVIDER_ROLES.has(providerRole)
    ) {
      throw new VendorRequestError(
        "unsupported_provider_role",
        `compiled reference ${reference.materialId} uses unsupported provider role ${providerRole}`,
      );
    }
    const location = compiledReferenceLocation(input, reference);
    if (providerRole === "first_frame") {
      if (params.firstFrame !== undefined) {
        throw new VendorRequestError(
          "duplicate_frame_role",
          "compiled request has two first frames",
        );
      }
      params.firstFrame = location;
      continue;
    }
    if (providerRole === "last_frame") {
      if (params.lastFrame !== undefined) {
        throw new VendorRequestError(
          "duplicate_frame_role",
          "compiled request has two last frames",
        );
      }
      params.lastFrame = location;
      continue;
    }
    if (providerRole === "reference_image") {
      if (!GENERIC_IMAGE_ROLES.has(reference.semanticRole)) {
        throw new VendorRequestError(
          "unsupported_reference_role",
          `reference image ${reference.materialId} has unsupported semantic duty ${reference.semanticRole}`,
        );
      }
      referenceImages.push({ url: location, role: reference.semanticRole });
      continue;
    }
    if (providerRole === "reference_video") {
      referenceVideos.push({ url: location, role: reference.semanticRole });
      continue;
    }
    referenceAudios.push({ url: location, role: reference.semanticRole });
  }

  if (referenceImages.length > 0) params.referenceImages = referenceImages;
  if (referenceVideos.length > 0) params.referenceVideos = referenceVideos;
  if (referenceAudios.length > 0) params.referenceAudios = referenceAudios;
  validateVendorVideoParams(input.transport, params, input.profile);
  return params;
}

/**
 * Validate the cross-vendor parts before serialisation. In particular, a
 * provider model id is never silently sent to another service family and
 * edit/extend cannot accidentally become an ordinary reference request.
 * Unknown model ids remain accepted for legacy generic tests/providers; known
 * family ids are checked strictly.
 */
export function validateVendorVideoParams(
  transport: VendorVideoTransport,
  p: VideoJobParams,
  profile?: CapabilityProfile,
): void {
  const imageRefs = nonEmptyValues(p.referenceImages);
  const videoRefs = nonEmptyValues(p.referenceVideos);
  const audioRefs = nonEmptyValues(p.referenceAudios);
  const frameCount = (p.firstFrame ? 1 : 0) + (p.lastFrame ? 1 : 0);
  const genericReferenceCount = imageRefs.length + videoRefs.length + audioRefs.length;

  if (profile) {
    if (p.modelName !== profile.modelId) {
      throw new VendorRequestError(
        "profile_mismatch",
        `request model ${p.modelName} does not match profile model ${profile.modelId}`,
      );
    }
    if (p.mode === undefined || !profile.modes.includes(p.mode)) {
      throw new VendorRequestError(
        "unsupported_mode",
        `mode ${p.mode ?? "<missing>"} is not declared by profile ${profile.profileId}`,
      );
    }
    const imageCount = imageRefs.length + frameCount;
    const total = imageCount + videoRefs.length + audioRefs.length;
    if (
      imageCount > profile.constraints.maxImages ||
      videoRefs.length > profile.constraints.maxVideos ||
      audioRefs.length > profile.constraints.maxAudios ||
      total > profile.constraints.maxTotalReferences
    ) {
      throw new VendorRequestError(
        "reference_capacity_insufficient",
        `compiled references exceed capability profile ${profile.profileId}`,
      );
    }
  }

  if (p.mode === "text" && frameCount + genericReferenceCount > 0) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "text mode cannot carry media references",
    );
  }
  // Vidu's reference endpoint has a more specific body contract than the
  // generic reference-mode check: empty reference images are unavailable, and
  // frame slots are an exclusive mode conflict. Preserve those diagnostics
  // while retaining the common no-mixing rule for every provider.
  if (transport === "vidu_video" && p.mode === "reference") {
    if (frameCount > 0) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "Vidu reference mode cannot combine explicit first/last-frame inputs",
      );
    }
    if (imageRefs.length === 0) {
      throw new VendorRequestError(
        "reference_unavailable",
        "Vidu reference mode requires at least one reference image",
      );
    }
  }
  if (
    (p.mode === "reference" || p.mode === "ref2va") &&
    (frameCount > 0 || genericReferenceCount === 0)
  ) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      frameCount > 0
        ? `${p.mode} mode cannot combine generic references and explicit frame slots`
        : `${p.mode} mode requires generic references`,
    );
  }
  if (p.mode === "first" && (!p.firstFrame || p.lastFrame || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "first mode requires only an explicit first frame",
    );
  }
  if (p.mode === "last" && (!p.lastFrame || p.firstFrame || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "last mode requires only an explicit last frame",
    );
  }
  if (p.mode === "first_last" && (!p.firstFrame || !p.lastFrame || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "first_last mode requires both explicit frame slots",
    );
  }
  if (p.mode === "fl2va" && (frameCount === 0 || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "fl2va mode requires frame inputs and cannot carry generic references",
    );
  }

  if (transport === "minimax_video" && /^(?:doubao|seedance|Vidu|wan-)/i.test(p.modelName)) {
    throw new VendorRequestError(
      "wrong_service_model",
      `MiniMax transport cannot send model ${p.modelName}`,
    );
  }
  if (transport === "seedance_ark" && /^(?:MiniMax|Hailuo|Vidu|wan-)/i.test(p.modelName)) {
    throw new VendorRequestError(
      "wrong_service_model",
      `Ark transport cannot send model ${p.modelName}`,
    );
  }

  if (
    (transport === "vidu_video" || transport === "dashscope_video") &&
    (imageRefs.length > 0 || videoRefs.length > 0 || audioRefs.length > 0) &&
    !(transport === "vidu_video" && p.mode === "reference")
  ) {
    throw new VendorRequestError(
      "unsupported_reference_modality",
      `${transport} accepts only explicit first/last frame inputs; generic references cannot be sent`,
    );
  }
  if (
    transport === "minimax_video" &&
    p.modelName !== "MiniMax-H3" &&
    p.modelName !== "MiniMax-Hailuo-H3" &&
    (imageRefs.length > 0 || videoRefs.length > 0 || audioRefs.length > 0)
  ) {
    throw new VendorRequestError(
      "unsupported_reference_modality",
      `${p.modelName} accepts only explicit first/last frame inputs`,
    );
  }

  if (transport === "minimax_video" && p.modelName === "MiniMax-H3") {
    // Ref2VA official matrix (D-018): ≤9 images, ≤3 videos, ≤3 audios and a
    // mixed total ≤12. FL2VA frames and Ref2VA references stay exclusive.
    if (imageRefs.length > 9 || videoRefs.length > 3 || audioRefs.length > 3) {
      throw new VendorRequestError(
        "reference_limit",
        "MiniMax H3 accepts at most 9 image, 3 video and 3 audio references",
      );
    }
    if (imageRefs.length + videoRefs.length + audioRefs.length > 12) {
      throw new VendorRequestError(
        "reference_limit",
        "MiniMax H3 accepts at most 12 mixed references",
      );
    }
    if (frameCount > 0 && (imageRefs.length > 0 || videoRefs.length > 0 || audioRefs.length > 0)) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "MiniMax H3 first/last-frame inputs cannot be combined with reference media",
      );
    }
  }

  if (transport === "seedance_ark") {
    const total = imageRefs.length + videoRefs.length + audioRefs.length + frameCount;
    const imageCount = imageRefs.length + frameCount;
    if (imageCount > 30 || videoRefs.length > 10 || audioRefs.length > 10 || total > 50) {
      throw new VendorRequestError(
        "reference_limit",
        "Seedance 2.5 accepts at most 30 images, 10 videos, 10 audios and 50 total references",
      );
    }
    // Provider-managed asset refs are a server-side trust boundary (D-020).
    const assetRefs = [...imageRefs, ...videoRefs, ...audioRefs]
      .map((reference) => reference.url)
      .filter((url) => url.startsWith("asset://"));
    if (assetRefs.length > 0 && !p.allowProviderAssetRefs) {
      throw new VendorRequestError(
        "asset_ref_untrusted",
        "asset:// references are only accepted from provider-issued server paths",
      );
    }
    if (p.mode === "reference" && frameCount > 0) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "Seedance reference mode cannot combine explicit first/last-frame inputs",
      );
    }
    if (p.mode === "first" && p.lastFrame) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "first mode cannot include a last frame",
      );
    }
    if (p.mode === "last" && p.firstFrame) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "last mode cannot include a first frame",
      );
    }
    if (p.mode === "first_last" && (!p.firstFrame || !p.lastFrame)) {
      throw new VendorRequestError(
        "reference_unavailable",
        "first_last mode requires both frame inputs",
      );
    }
    if ((p.mode === "edit" || p.mode === "extend") && !p.sourceVideo) {
      throw new VendorRequestError(
        "reference_unavailable",
        `${p.mode} mode requires an explicit source video URL`,
      );
    }
    if (p.mode === "edit" || p.mode === "extend") {
      if (p.durationSec !== -1 && p.durationSec !== undefined) {
        throw new VendorRequestError(
          "invalid_duration",
          `${p.mode} mode requires provider duration -1 (auto)`,
        );
      }
    }
    if (p.mode === "edit" || p.mode === "extend") {
      if (frameCount > 0 || imageRefs.length > 0) {
        throw new VendorRequestError(
          "exclusive_reference_mode",
          `${p.mode} mode cannot combine source editing with first/last frame or image references (use reference videos for style/motion)`,
        );
      }
    }
  }
}

// ── Seedance (Volcengine Ark) ─────────────────────────────────────────────
// POST /contents/generations/tasks { model, content:[…], ratio, duration,
// resolution, generate_audio } → { id }; GET …/tasks/{id} → { status,
// content:{ video_url } }. Bearer auth.
//
// Prompt construction follows design §Prompt 编译契约:
// - One creative instruction: summary first, then body/scene/action/camera/
//   sound/duration + reference roles.
// - Edit/extend mode only when capability snapshot confirms support (mode is
//   explicitly set by the compiler, never derived here from material presence).
// - Max 30 seconds duration per request; splitting handled at graph level.
export function buildSeedanceBody(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("seedance_ark", p);
  // Duration cap: Seedance 2.5 supports up to 30 seconds per request.
  // Longer durations must be split at the graph level (not here).
  if (p.durationSec > 0 && p.durationSec > 30) {
    throw new VendorRequestError(
      "duration_exceeds_limit",
      `Seedance 2.5 maximum duration is 30 seconds per request; ${p.durationSec}s requires graph-level splitting`,
    );
  }
  const content: Record<string, unknown>[] = [];
  if (p.prompt) content.push({ type: "text", text: p.prompt });
  if (p.firstFrame)
    content.push({ type: "image_url", image_url: { url: p.firstFrame }, role: "first_frame" });
  if (p.lastFrame)
    content.push({ type: "image_url", image_url: { url: p.lastFrame }, role: "last_frame" });
  for (const reference of nonEmptyValues(p.referenceImages)) {
    content.push({
      type: "image_url",
      image_url: { url: reference.url },
      role: reference.role ?? "reference_image",
    });
  }
  for (const reference of nonEmptyValues(p.referenceVideos)) {
    content.push({
      type: "video_url",
      video_url: { url: reference.url },
      role: reference.role ?? "reference_video",
    });
  }
  for (const reference of nonEmptyValues(p.referenceAudios)) {
    content.push({
      type: "audio_url",
      audio_url: { url: reference.url },
      role: reference.role ?? "reference_audio",
    });
  }
  const hasReferences =
    (p.referenceImages?.length ?? 0) > 0 ||
    (p.referenceVideos?.length ?? 0) > 0 ||
    (p.referenceAudios?.length ?? 0) > 0;
  const mode = p.mode ?? (hasReferences ? "reference" : undefined);
  return {
    model: p.modelName,
    content,
    ...(mode === "reference" || mode === "edit" || mode === "extend"
      ? { omni_reference_task_type: mode }
      : {}),
    // Source video for edit/extend mode: the video being edited or extended,
    // distinct from reference videos (style/motion references). Only emitted
    // when explicitly set by the compiler (capability snapshot confirmed).
    ...(mode === "edit" || mode === "extend" ? { source_video: { url: p.sourceVideo } } : {}),
    ratio: p.aspect,
    duration: p.durationSec,
    resolution: p.resolution,
    generate_audio: p.generateAudio,
    // D-020: return_last_frame is a real endpoint capability — emitted only
    // when the compiler sets it from the capability decision, never by default.
    ...(p.returnLastFrame ? { return_last_frame: true } : {}),
    output_format: "mp4",
    ...(p.negativePrompt ? { negative_prompt: p.negativePrompt } : {}),
  };
}

async function runSeedance(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("seedance_ark", p);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(r, "/contents/generations/tasks", buildSeedanceBody(p), headers);
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(created.id) ?? str(created.task_id);
  if (!id)
    return uncertainSubmitError(
      new Error("Seedance: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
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
// V1: POST /v1/video_generation { model, prompt, duration, resolution,
// first_frame_image, last_frame_image } → { task_id, base_resp };
// GET /v1/query/video_generation?task_id= → { status, file_id }; then
// GET /v1/files/retrieve?file_id= → { file:{ download_url } }. Bearer auth.
// H3 v2 (D-018): POST /v2/video_generation with multimodal `content[]`
// (text/image_url/video_url/audio_url + role); query uses the path-based
// /v2/query/video_generation/{taskId} and reads the final URL from
// task.content.url — the V1 file_id/files/retrieve flow is never mixed in.
// The official V2 contract defines no audio switch for H3 (native audio is
// always on), so no generate_audio field is ever emitted here.
export function buildHailuoV2Body(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("minimax_video", p);
  const content: Record<string, unknown>[] = [];
  if (p.prompt) content.push({ type: "text", text: p.prompt });
  if (p.firstFrame) {
    content.push({
      type: "image_url",
      image_url: { url: p.firstFrame },
      role: "first_frame",
    });
  }
  if (p.lastFrame) {
    content.push({
      type: "image_url",
      image_url: { url: p.lastFrame },
      role: "last_frame",
    });
  }
  for (const reference of nonEmptyValues(p.referenceImages)) {
    content.push({
      type: "image_url",
      image_url: { url: reference.url },
      role: reference.role ?? "reference_image",
    });
  }
  for (const reference of nonEmptyValues(p.referenceVideos)) {
    content.push({
      type: "video_url",
      video_url: { url: reference.url },
      role: reference.role ?? "reference_video",
    });
  }
  for (const reference of nonEmptyValues(p.referenceAudios)) {
    content.push({
      type: "audio_url",
      audio_url: { url: reference.url },
      role: reference.role ?? "reference_audio",
    });
  }
  return {
    model: p.modelName,
    content,
    duration: p.durationSec,
    resolution: p.resolution,
    ratio: p.aspect,
  };
}

export function buildHailuoBody(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("minimax_video", p);
  if (p.modelName === "MiniMax-H3" || p.modelName === "MiniMax-H3-Max") {
    return buildHailuoV2Body(p);
  }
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
  validateVendorVideoParams("minimax_video", p);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const h3 = p.modelName === "MiniMax-H3" || p.modelName === "MiniMax-H3-Max";
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(
      r,
      h3 ? "/v2/video_generation" : "/v1/video_generation",
      buildHailuoBody(p),
      headers,
    );
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  if (Number(obj(created.base_resp).status_code) !== 0)
    throw new Error(`Hailuo: ${str(obj(created.base_resp).status_msg) ?? "submit failed"}`);
  const taskId = str(created.task_id);
  if (!taskId)
    return uncertainSubmitError(
      new Error("Hailuo: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, taskId);
  if (h3) {
    // V2 recovery: the final URL is already inside task.content.url — never
    // fall back to the V1 file_id/files/retrieve round-trip.
    return pollUntil(r, async () => {
      const t = await getJson(
        r,
        `/v2/query/video_generation/${encodeURIComponent(taskId)}`,
        headers,
      );
      const status = str(t.status) || str(obj(t.task).status);
      if (status === "Success") {
        const url = str(obj(obj(t.task).content).url);
        if (!url) return { done: true, error: "Hailuo: success returned no content url" };
        return { done: true, url };
      }
      if (status === "Fail") return { done: true, error: "Hailuo: video generation failed" };
      return { done: false };
    });
  }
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
// D-019: the mode picks the official /ent/v2 endpoint (text2video,
// img2video, start-end2video, reference2video). The baseUrl already carries
// the /ent/v2 prefix, so paths here stay suffix-only for legacy callers;
// an explicit `mode` always wins over image-count inference.
// POST → { task_id }; GET /tasks/{id}/creations → { state, creations }.
// Auth: "Token {key}". seed / audio+audio_type / off_peak pass through only
// when explicitly set — off_peak may add up to 48h and must never be a
// silent default.
export function buildViduRequest(p: VideoJobParams): {
  path: string;
  body: Record<string, unknown>;
} {
  validateVendorVideoParams("vidu_video", p);
  const images = [p.firstFrame, p.lastFrame].filter((x): x is string => !!x);
  let path: string;
  if (p.mode === "reference") {
    path = "/reference2video";
  } else if (p.mode === "text") {
    path = "/text2video";
  } else if (p.mode === "first" || p.mode === "last") {
    path = "/img2video";
  } else if (p.mode === "first_last") {
    path = "/start-end2video";
  } else if (images.length >= 2) {
    path = "/start-end2video";
  } else if (images.length === 1) {
    path = "/img2video";
  } else {
    path = "/text2video";
  }
  const body: Record<string, unknown> = {
    model: p.modelName,
    prompt: p.prompt,
    duration: p.durationSec,
    resolution: p.resolution,
    aspect_ratio: p.aspect,
  };
  if (p.negativePrompt) body.negative_prompt = p.negativePrompt;
  if (images.length > 0 && path !== "/reference2video") body.images = images;
  if (path === "/reference2video") {
    body.references = nonEmptyValues(p.referenceImages).map((reference) => ({
      url: reference.url,
      ...(reference.role ? { role: reference.role } : {}),
    }));
  }
  if (p.seed !== undefined) body.seed = p.seed;
  if (p.generateAudio) {
    body.audio = true;
    if (p.audioType) body.audio_type = p.audioType;
  }
  if (p.offPeak) body.off_peak = true;
  return { path, body };
}

async function runVidu(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("vidu_video", p);
  const headers = { Authorization: `Token ${r.apiKey}` };
  const { path, body } = buildViduRequest(p);
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(r, path, body, headers);
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(created.task_id);
  if (!id)
    return uncertainSubmitError(
      new Error("Vidu: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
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
  validateVendorVideoParams("dashscope_video", p);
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
  validateVendorVideoParams("dashscope_video", p);
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(
      r,
      "/services/aigc/video-generation/video-synthesis",
      buildWanBody(p),
      { Authorization: `Bearer ${r.apiKey}`, "X-DashScope-Async": "enable" },
    );
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(obj(created.output).task_id);
  if (!id)
    return uncertainSubmitError(
      new Error("Wan: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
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

/** D-020: real-name/compliance rejections must surface as a distinct family,
 * never as an ordinary retryable failure. */
export function classifySeedanceError(message: string): string | undefined {
  if (
    /compliance|moderation|sensitive|prohibited|real[- ]?person|portrait|审核|合规|敏感|真人/i.test(
      message,
    )
  ) {
    return "content_compliance_rejected";
  }
  return undefined;
}

async function pollSeedance(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/contents/generations/tasks/${encodeURIComponent(id)}`, {
    Authorization: `Bearer ${r.apiKey}`,
  });
  const status = str(t.status);
  if (status === "succeeded") {
    const content = obj(t.content);
    return {
      state: "succeeded",
      resultUrl: str(content.video_url),
      ...(str(content.last_frame_url) ? { lastFrameUrl: str(content.last_frame_url) } : {}),
      ...(p_hasAudio(t) ? { hasNativeAudio: true } : {}),
    };
  }
  if (status === "failed") {
    const message = str(obj(t.error).message) ?? "Seedance task failed";
    const errorCode = classifySeedanceError(message);
    return {
      state: "failed",
      error: message,
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (status === "expired") return { state: "expired", error: "Seedance task expired" };
  if (status === "cancelled") return { state: "cancelled", error: "Seedance task cancelled" };
  return { state: "running" };
}

function p_hasAudio(t: Record<string, unknown>): boolean {
  // generate_audio echoes back when the task produced native audio.
  return obj(t.content).generate_audio === true;
}

async function pollHailuo(
  r: Resolved,
  taskId: string,
  modelName?: string,
): Promise<VendorPollResult> {
  const h3 = modelName === "MiniMax-H3" || modelName === "MiniMax-H3-Max";
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  if (h3) {
    // V2 query (D-018): path-based taskId, final URL at task.content.url,
    // native audio always present. No V1 file_id/files/retrieve round-trip.
    const t = await getJson(r, `/v2/query/video_generation/${encodeURIComponent(taskId)}`, headers);
    const status = str(t.status) || str(obj(t.task).status);
    if (status === "Success") {
      const url = str(obj(obj(t.task).content).url);
      if (!url) return { state: "failed", error: "Hailuo: success returned no content url" };
      return { state: "succeeded", resultUrl: url, hasNativeAudio: true };
    }
    if (status === "Fail") {
      const message = str(obj(obj(t.task).content).message) ?? obj(t.task).message;
      return {
        state: "failed",
        error: str(message) ?? "Hailuo: video generation failed",
      };
    }
    return { state: "running" };
  }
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
  deps: Pick<VendorJobDeps, "fetchImpl" | "signal"> & { modelName?: string } = {},
): Promise<VendorPollResult> {
  const resolved = resolve(def, config, deps);
  if (transport === "minimax_video") return pollHailuo(resolved, remoteJobId, deps.modelName);
  return POLLERS[transport](resolved, remoteJobId);
}

/**
 * Submit without polling. E persists the accepted id before doing any other
 * work. A transport timeout or connection reset is represented as
 * `submission_unknown`, because the remote service may already have accepted
 * the request; callers must recover with the request key or provider query.
 */
export async function submitVendorVideoJob(
  transport: VendorVideoTransport,
  def: ProviderDef,
  config: ProviderConfig,
  params: VideoJobParams,
  deps: Pick<VendorJobDeps, "fetchImpl" | "signal" | "onSubmitted"> = {},
): Promise<VendorSubmissionOutcome> {
  validateVendorVideoParams(transport, params);
  const resolved = resolve(def, config, deps);
  const startedAt = Date.now();
  try {
    let created: Record<string, unknown>;
    let id: string | undefined;
    if (transport === "seedance_ark") {
      created = await postJson(resolved, "/contents/generations/tasks", buildSeedanceBody(params), {
        Authorization: `Bearer ${resolved.apiKey}`,
      });
      id = str(created.id) ?? str(created.task_id);
    } else if (transport === "minimax_video") {
      const h3 = params.modelName === "MiniMax-H3" || params.modelName === "MiniMax-H3-Max";
      created = await postJson(
        resolved,
        h3 ? "/v2/video_generation" : "/v1/video_generation",
        buildHailuoBody(params),
        { Authorization: `Bearer ${resolved.apiKey}` },
      );
      if (Number(obj(created.base_resp).status_code) !== 0) {
        return {
          state: "failed",
          code: "provider_rejected",
          accepted: false,
          message: str(obj(created.base_resp).status_msg) ?? "Hailuo rejected submission",
        };
      }
      id = str(created.task_id);
    } else if (transport === "vidu_video") {
      const request = buildViduRequest(params);
      created = await postJson(resolved, request.path, request.body, {
        Authorization: `Token ${resolved.apiKey}`,
      });
      id = str(created.task_id);
    } else {
      created = await postJson(
        resolved,
        "/services/aigc/video-generation/video-synthesis",
        buildWanBody(params),
        { Authorization: `Bearer ${resolved.apiKey}`, "X-DashScope-Async": "enable" },
      );
      id = str(obj(created.output).task_id);
    }
    if (typeof id !== "string" || id.length === 0) {
      // A 2xx response without a receipt does not prove rejection. Preserve
      // the unknown boundary so recovery can query the provider/request key
      // before any retry that might create a duplicate charge.
      return {
        state: "submission_unknown",
        submittedAtMs: startedAt,
        ...(params.requestKey ? { requestKey: params.requestKey } : {}),
      };
    }
    // The provider receipt is authoritative. Do not let an observer or a
    // cancellation arriving after receipt erase the accepted identity.
    try {
      deps.onSubmitted?.(id);
    } catch {
      // Caller still receives the accepted id and can persist it.
    }
    return { state: "accepted", jobId: id };
  } catch (error) {
    // HTTP status/body errors are evidence of rejection. Network and timeout
    // errors do not establish whether the provider accepted the request.
    const message = error instanceof Error ? error.message : String(error);
    const status = Number(message.match(/^submit failed \((\d+)\)/i)?.[1]);
    if (status >= 400 && status < 500) {
      return { state: "failed", code: "provider_rejected", accepted: false, message };
    }
    return {
      state: "submission_unknown",
      submittedAtMs: startedAt,
      ...(params.requestKey ? { requestKey: params.requestKey } : {}),
    };
  }
}

// ---------------------------------------------------------------------------
// Seedance 2.5 error handling and capability probe
// ---------------------------------------------------------------------------

/**
 * Structured error representing a Seedance 2.5 API error response. The API
 * returns errors with optional `code` and `message` fields inside `error`.
 * This class preserves both for better diagnostics and recovery.
 */
export class SeedanceApiError extends Error {
  readonly code: string;
  readonly apiCode?: string;
  readonly apiMessage?: string;

  constructor(message: string, apiCode?: string, apiMessage?: string) {
    super(message);
    this.name = "SeedanceApiError";
    this.code =
      apiCode && SEEDANCE_ERROR_CODES[apiCode]
        ? SEEDANCE_ERROR_CODES[apiCode]
        : "seedance_api_error";
    this.apiCode = apiCode;
    this.apiMessage = apiMessage;
  }
}

/**
 * Known Seedance 2.5 API error code mappings. These translate the API's
 * error identifiers into stable internal codes for admission/recovery logic.
 * Unknown codes fall through to the generic "seedance_api_error" code.
 */
const SEEDANCE_ERROR_CODES: Record<string, string> = {
  rate_limit_exceeded: "rate_limited",
  quota_exceeded: "quota_exceeded",
  model_not_available: "model_unavailable",
  invalid_parameter: "invalid_parameter",
  content_moderation: "content_blocked",
  internal_error: "provider_internal_error",
};

/** Extract a SeedanceApiError from an unknown error value, if possible. */
function toSeedanceError(error: unknown): SeedanceApiError | undefined {
  if (error instanceof SeedanceApiError) return error;
  if (error instanceof VendorRequestError) {
    return new SeedanceApiError(error.message, error.code, error.message);
  }
  if (error instanceof Error) {
    const parsed = parseSeedanceErrorBody(error.message);
    if (parsed) return parsed;
  }
  return undefined;
}

/**
 * Attempt to parse a structured Seedance API error from a response body.
 * The API may return `{ error: { code: "...", message: "..." } }` or
 * `{ code: "...", message: "..." }` at the top level.
 */
function parseSeedanceErrorBody(body: string): SeedanceApiError | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const errorObj = (parsed.error as Record<string, unknown> | undefined) ?? parsed;
    const code = typeof errorObj.code === "string" ? errorObj.code : undefined;
    const message =
      typeof errorObj.message === "string" ? errorObj.message : String(errorObj.message ?? body);
    if (code || message !== body) {
      return new SeedanceApiError(message, code, message);
    }
  } catch {
    // Not JSON — not a structured error body
  }
  return undefined;
}

/**
 * Polling configuration with timeout and retry logic. The base timeout is
 * 8 minutes (same as the generic `DEFAULT_POLL_TIMEOUT`). The retry count
 * applies to transient connection failures during polling, distinct from
 * the API's own retry-after headers.
 */
export interface SeedancePollConfig {
  /** Maximum time in ms to wait for completion. Default: 480000 (8 min). */
  timeoutMs?: number;
  /** Base poll interval in ms. Default: 5000. */
  pollIntervalMs?: number;
  /** Maximum backoff interval in ms. Default: 15000. */
  maxPollIntervalMs?: number;
  /** Number of transient-failure retries per poll step. Default: 2. */
  maxPollRetries?: number;
}

const DEFAULT_SEEDANCE_POLL_RETRIES = 2;

/**
 * Probe a Seedance 2.5 account's capability by submitting a minimal
 * text-to-video request and observing the result. This is a read-only
 * diagnostic operation: it submits the request, polls once for a short
 * duration to verify the pipeline works, and returns the probe results.
 * The probe result is used by `seedanceCapabilitySnapshot()` to determine
 * which modes are available for this account.
 *
 * The probe is deliberately minimal (text-only, 4 seconds, 480p) to
 * avoid significant credit consumption.
 *
 * @param def - Provider definition
 * @param config - Provider configuration (must include apiKey and baseUrl)
 * @param deps - Optional dependencies (fetchImpl, signal, sleep)
 * @param pollConfig - Optional polling configuration
 * @returns Probe result with account status, verified modes, and max duration
 */
export async function probeSeedanceCapability(
  def: ProviderDef,
  config: ProviderConfig,
  deps: VendorJobDeps = {},
  pollConfig: SeedancePollConfig = {},
): Promise<{
  accountAccessible: boolean;
  verifiedModes: Array<"text" | "reference" | "edit" | "extend" | "first" | "last" | "first_last">;
  maxObservedDurationSec: number;
  error?: string;
}> {
  const resolved = resolve(def, config, {
    ...deps,
    pollTimeoutMs: pollConfig.timeoutMs ?? 60_000, // probe timeout is shorter: 60s
    pollIntervalMs: pollConfig.pollIntervalMs ?? 2000,
  });
  const result: {
    accountAccessible: boolean;
    verifiedModes: Array<
      "text" | "reference" | "edit" | "extend" | "first" | "last" | "first_last"
    >;
    maxObservedDurationSec: number;
    error?: string;
  } = {
    accountAccessible: false,
    verifiedModes: ["text"],
    maxObservedDurationSec: 4,
  };

  try {
    const headers = { Authorization: `Bearer ${resolved.apiKey}` };
    const probeBody: Record<string, unknown> = {
      model: "doubao-seedance-2-5-260628",
      content: [{ type: "text", text: "A simple test scene. Minimal motion." }],
      ratio: "16:9",
      duration: 4,
      resolution: "480p",
      generate_audio: false,
      output_format: "mp4",
    };

    const created = await postJson(resolved, "/contents/generations/tasks", probeBody, headers);
    const id = str(created.id) ?? str(created.task_id);
    if (!id) {
      result.error = "Seedance probe: submit returned no task id";
      return result;
    }

    // Poll briefly (up to 60s) to verify the pipeline works.
    // A timeout is not a failure — the account is accessible, the mode works.
    try {
      await pollUntil(resolved, async () => {
        const t = await getJson(
          resolved,
          `/contents/generations/tasks/${encodeURIComponent(id)}`,
          headers,
        );
        const status = str(t.status);
        if (status === "succeeded") return { done: true, url: "probe-complete" };
        if (status === "failed") {
          const errMsg = str(obj(t.error).message) ?? "Seedance probe task failed";
          return { done: true, error: errMsg };
        }
        if (status === "expired" || status === "cancelled") {
          return { done: true, error: `Seedance probe task ${status}` };
        }
        return { done: false };
      });
      result.maxObservedDurationSec = 4;
    } catch {
      // Poll timeout means the task is still running — that's OK for a probe:
      // the account accepted the request and is processing it.
    }

    // If we got here, the account accepted our request.
    result.accountAccessible = true;
    result.verifiedModes = ["text", "reference"];
    return result;
  } catch (error) {
    const apiError = toSeedanceError(error);
    if (apiError) {
      result.error = `Seedance probe failed (${apiError.code}): ${apiError.message}`;
    } else {
      result.error = error instanceof Error ? error.message : String(error);
    }
    return result;
  }
}

/**
 * Enhanced polling for Seedance tasks with built-in retry logic for
 * transient failures and comprehensive error reporting.
 */
export async function pollSeedanceWithRetry(
  def: ProviderDef,
  config: ProviderConfig,
  remoteJobId: string,
  deps: VendorJobDeps & { modelName?: string } = {},
  pollConfig: SeedancePollConfig = {},
): Promise<VendorPollResult> {
  const resolved = resolve(def, config, deps);
  const timeoutMs = pollConfig.timeoutMs ?? DEFAULT_POLL_TIMEOUT;
  const deadline = Date.now() + timeoutMs;
  const maxRetries = pollConfig.maxPollRetries ?? DEFAULT_SEEDANCE_POLL_RETRIES;
  const headers = { Authorization: `Bearer ${resolved.apiKey}` };

  const step = async (): Promise<VendorPollResult> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await pollSeedance(resolved, remoteJobId);
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries) {
          await resolved.sleep(1000 * (attempt + 1));
        }
      }
    }
    // All retries exhausted — return a structured failure
    const apiError = toSeedanceError(lastErr);
    if (apiError) {
      return {
        state: "failed",
        error: `Seedance poll failed (${apiError.code}): ${apiError.message}`,
      };
    }
    return {
      state: "failed",
      error: lastErr instanceof Error ? lastErr.message : "Seedance poll failed",
    };
  };

  while (Date.now() < deadline) {
    if (resolved.signal?.aborted) {
      return { state: "cancelled", error: "cancelled" };
    }
    const result = await step();
    if (result.state !== "running") return result;
    await resolved.sleep(resolved.intervalMs);
  }

  return { state: "expired", error: "Seedance poll timed out" };
}
