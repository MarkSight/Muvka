import {
  type GenerationMode,
  type InputContract,
  InputContractSchema,
  defaultStableHash,
} from "@markartland/shared";

/**
 * ComfyUI workflow adaptation — the pure half. A ComfyUI API-format workflow is
 * a flat map of node id → { inputs, class_type, _meta }. Rather than make the
 * user hand-map injection points, we DETECT them from node class types and
 * titles, so registering a workflow is just "upload the API json".
 *
 * The HTTP/upload transport (Node-only: fs + multipart) lives in the web server
 * lib; everything here is pure and unit-tested.
 */

export interface ComfyNode {
  inputs: Record<string, unknown>;
  class_type: string;
  _meta?: { title?: string };
}
export type ComfyGraph = Record<string, ComfyNode>;

/**
 * A ReferenceLatent "ladder": the additive reference-image structure used by
 * Flux-style edit/reference workflows. A base text→image graph (CLIPTextEncode
 * positive/negative) is extended by N stacked ReferenceLatent groups, each
 * group adding one image and rewiring the sampler's conditioning one rung
 * deeper. Detecting it lets the engine run the SAME workflow with 0..N images:
 * point the sampler at the rung matching the supplied count and the unused
 * groups fall away. Mirrors the external reference vendor's getWorkflowJson by-count
 * construction, but derived from the graph instead of hand-coded node ids.
 */
export interface ComfyReferenceChain {
  samplerNodeId: string;
  positiveKey: string;
  negativeKey: string;
  /** conditioning node to wire into the sampler for k images; index 0..capacity */
  positiveByCount: string[];
  negativeByCount: string[];
  /** the image-loader node for each group, in reference order; length = capacity */
  imageLoaders: string[];
}

/** Where the engine injects each value, discovered from the graph. */
export interface ComfyWorkflowMapping {
  kind: "image" | "video";
  /** ordered LoadImage targets — one per reference slot; length = capacity */
  imagePaths: string[];
  /** role-aware frame slots when workflow titles identify first/last-frame inputs */
  imageSlots?: ComfyImageSlot[];
  /** ordered LoadAudio targets — driving clips for audio-driven (lipsync) video */
  audioPaths: string[];
  promptPath?: string;
  /** positive/negative CLIPTextEncode injection point for suppression text */
  negativePromptPath?: string;
  /** INTConstant titled "秒数"/seconds — receives raw seconds */
  durationPath?: string;
  /**
   * The video latent's frame-count target — a node `length` input, or an
   * INTConstant/node titled 帧数/总帧数/frames/length. Receives seconds CONVERTED
   * to frames (see framesForDuration); distinct from the seconds node.
   */
  frameLengthPath?: string;
  /** the workflow's intended output fps (帧率/fps node value); drives sec→frame */
  fps?: number;
  /** EmptyLatent/EmptyImage nodes whose width+height define the output pixels */
  dimensionPaths: { width: string; height: string }[];
  /** every randomisable seed input (KSampler.seed / SamplerCustom.noise_seed) */
  seedPaths: string[];
  /** the Save/Create node whose outputs hold the result file */
  outputNodeId?: string;
  /** present when the graph degrades to 0..N images via a ReferenceLatent ladder */
  referenceChain?: ComfyReferenceChain;
  /**
   * MiniMax H3 keyframe / omni-reference inputs. These are graph EDGES, so the
   * engine wires a loader node to them instead of writing a filename widget.
   */
  linkSlots?: ComfyLinkSlot[];
  /**
   * The lattice `frameLengthPath` snaps to. Defaults to the legacy 4n+1 video
   * latent grid; MiniMax H3 uses 17n+5.
   */
  frameGrid?: ComfyFrameGrid;
  /** width/height snap grid, when the model enforces one (H3: 32). */
  dimensionStep?: number;
  /** hard pixel-area ceiling; larger requests are scaled down (H3: 768×1344). */
  maxPixels?: number;
  /** the workflow renders its own soundtrack (H3 emits native stereo audio). */
  generatesAudio?: boolean;
  /** the H3 task family, when the graph contains an H3 conditioning node. */
  h3Task?: "fl2va" | "ref2va";
  /** Stable identity of the exact external workflow JSON. */
  workflowHash: string;
  /** Stable identity of the detected input/output mapping. */
  mappingHash: string;
  /** Prompt compiler stage selected by the actual graph topology. */
  promptStage: "creative_instruction" | "h3_rewrite";
  /** Modes the detected graph can receive without inventing an edge. */
  supportedModes: GenerationMode[];
}

export interface ComfyImageSlot {
  path: string;
  field: string;
  role: "first_frame" | "last_frame" | "identity_ref";
  required: boolean;
}

/* ── MiniMax H3 ────────────────────────────────────────────────────────────
 * H3 is an omni-modal video model whose ComfyUI nodes take IMAGE/AUDIO inputs
 * as graph EDGES (not filename widgets) and express clip length as a frame
 * count on a 17k+5 grid. That is a different injection shape from the
 * LoadImage + CLIPTextEncode + INTConstant workflows the detector was built
 * for, so it gets its own slot type and its own duration/resolution grid.
 */

export const H3_IMAGE_TO_VIDEO = "MiniMaxH3ImageToVideo";
export const H3_REFERENCE_TO_VIDEO = "MiniMaxH3ReferenceToVideo";
export const H3_EMPTY_LATENT = "EmptyMiniMaxH3LatentAV";
export const H3_ADD_GUIDE = "MiniMaxH3AddGuide";

/**
 * H3's latent length is a frame count on a 17k+5 grid at 24 fps: 5, 22, 39 …
 * (124 ≈ 5s, 362 ≈ 15s is the trained range — outside it the model is
 * untested, so requests are clamped into it rather than extrapolated).
 */
export const H3_FRAME_GRID = { step: 17, offset: 5, min: 124, max: 362 };
/** 768 × 1344: the model's trained pixel area. Larger requests are scaled down. */
export const H3_MAX_PIXELS = 768 * 1344;
/** width/height must land on this grid. */
export const H3_DIMENSION_STEP = 32;
/** H3 renders native stereo audio, always. */
export const H3_FPS = 24;

/**
 * Resolve the H3 task mode from a ComfyUI workflow graph. Returns "fl2va" when the
 * graph contains only `MiniMaxH3ImageToVideo` nodes, "ref2va" when it contains
 * `MiniMaxH3ReferenceToVideo` nodes, or `undefined` when the graph has no H3
 * conditioning (a pure text-to-image or classic video-latent workflow).
 *
 * This is a pure, deterministic read — it never mutates the graph — and is safe
 * to call before any injection or modification pass.
 */
export function resolveH3Mode(graph: ComfyGraph): "fl2va" | "ref2va" | undefined {
  let refFound = false;
  let imgFound = false;

  for (const id of Object.keys(graph)) {
    const cls = graph[id]?.class_type;
    if (cls === H3_REFERENCE_TO_VIDEO) {
      refFound = true;
    } else if (cls === H3_IMAGE_TO_VIDEO) {
      imgFound = true;
    }
  }

  if (refFound) return "ref2va";
  if (imgFound) return "fl2va";
  return undefined;
}

/** A ComfyUI IMAGE/AUDIO input is a graph edge, so we must point it at a loader. */
export interface ComfyLinkSlot {
  /** node input path, e.g. "136.inputs.ref_images.ref_image_0" */
  path: string;
  /** payload field the projector fills */
  field: string;
  role: "first_frame" | "last_frame" | "identity_ref" | "motion_video" | "audio_follow";
  required: boolean;
  /** "audio" slots are wired to a LoadAudio node; the rest to LoadImage */
  kind: "image" | "video" | "audio";
  /** the loader node already feeding this input, when the graph wires one */
  loader?: { nodeId: string; widgetKey: string };
}

/** The lattice a workflow's frame-count input snaps to (default: legacy 4n+1). */
export interface ComfyFrameGrid {
  step: number;
  offset: number;
  min: number;
  max: number;
}

/**
 * One autogrow reference group on `MiniMaxH3ReferenceToVideo`. ComfyUI expands
 * an `Autogrow` input into dotted ids: `<group>.<prefix><index>`, zero-based
 * (ref_images.ref_image_0 … ref_image_8). Every group is optional (min 0), so
 * the graph must tolerate any subset being connected.
 */
const H3_AUTOGROW_GROUPS = [
  {
    re: /^(?:ref_images\.)?ref_image_(\d+)$/,
    role: "identity_ref",
    kind: "image",
    max: 9,
  },
  {
    re: /^(?:ref_videos\.)?ref_video_(\d+)$/,
    role: "motion_video",
    kind: "video",
    max: 3,
  },
  {
    re: /^(?:ref_audios\.)?ref_audio_(\d+)$/,
    role: "audio_follow",
    kind: "audio",
    max: 3,
  },
] as const;

/** Classes that turn a seconds value into a frame count inside the graph. */
const SEC_TO_FRAME_CLASSES = new Set([
  "ComfyMathExpression",
  "MathExpression",
  "SimpleMath+",
  "SimpleMath",
]);

const NEGATIVE_RE = /neg|负/i;
const SECONDS_RE = /秒|second|duration/i;
// Frame-count node: a "length" input (Empty*LatentVideo, Wan/LTXV) or a node
// titled 帧数/总帧数/frames/length. Kept distinct from the seconds node so a
// graph that exposes BOTH gets seconds in one place and frames in the other.
const FRAMES_RE = /帧数|总帧数|frame|length/i;
const FPS_RE = /帧率|帧速|fps|frame.?rate/i;
/** ComfyUI's default video fps when a workflow declares none (Hunyuan/Comfy). */
const DEFAULT_FPS = 24;
const OUTPUT_PRIORITY = ["SaveVideo", "CreateVideo", "VHS_VideoCombine", "SaveImage", "SaveAudio"];

function outputNodeHasInput(node: ComfyNode): boolean {
  const keys = ["video", "videos", "image", "images", "audio", "gifs"];
  if (
    keys.some((key) => {
      const value = node.inputs[key];
      return Array.isArray(value) && typeof value[0] === "string";
    })
  )
    return true;
  // Some legacy SaveImage exports omit the output edge in API JSON but keep a
  // filename prefix. Preserve that compatibility while still rejecting a
  // completely missing output node and every video output without a media edge.
  return node.class_type === "SaveImage" && typeof node.inputs.filename_prefix === "string";
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
    .join(",")}}`;
}
/**
 * External LTX workflows sometimes calculate latent length through a linked
 * INTConstant → math node chain. These node types are the only safe fallback
 * targets: replacing `length` on the cloned submit graph bypasses the chain
 * without mutating the user-owned workflow file.
 */
const LTX_DURATION_NODE_TYPES = new Set(["EmptyLTXVLatentVideo", "EmptyLTXVLatentVideoAudio"]);

function title(node: ComfyNode): string {
  return node._meta?.title ?? "";
}

function numericInput(node: ComfyNode, key: string): number | undefined {
  const v = node.inputs[key];
  return typeof v === "number" ? v : undefined;
}

/** A literal INTConstant/PrimitiveInt value, by node id; undefined if not literal. */
function constValue(node: ComfyNode): number | undefined {
  return numericInput(node, "value");
}

/**
 * Convert a clip's duration in seconds to a valid ComfyUI latent frame count.
 * Video-latent length nodes require a count of the form `n * step + 1`; the
 * legacy/default widget step is 4 (e.g. Hunyuan default 25 = 4·6+1, Wan 81 =
 * 4·20+1). We take round(seconds·fps) then snap to the nearest valid count.
 * A non-positive, fractional, or non-finite step is invalid and falls back to
 * the legacy step so callers cannot emit a malformed latent length.
 */
export function framesForDuration(seconds: number, fps: number, step = 4, offset = 1): number {
  const safeStep = Number.isInteger(step) && step > 0 ? step : 4;
  const safeOffset = Number.isInteger(offset) ? offset : 1;
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_FPS;
  const raw = Math.round(safeSeconds * safeFps);
  const snapped = Math.round((raw - safeOffset) / safeStep) * safeStep + safeOffset;
  return Math.max(1, snapped);
}

/** The legacy 4n+1 video-latent grid, used when a workflow declares none. */
const LEGACY_FRAME_GRID: ComfyFrameGrid = {
  step: 4,
  offset: 1,
  min: 1,
  max: Number.MAX_SAFE_INTEGER,
};

/**
 * Snap a duration to a workflow's frame grid, then clamp into its valid span.
 * MiniMax H3 uses 17n+5 and is only trained on ~124–362 frames, so a 3s
 * request becomes the shortest trained clip rather than an untested extrapolation.
 */
export function framesForGrid(seconds: number, fps: number, grid?: ComfyFrameGrid): number {
  const validGrid =
    grid &&
    Number.isInteger(grid.step) &&
    grid.step > 0 &&
    Number.isInteger(grid.offset) &&
    Number.isInteger(grid.min) &&
    Number.isInteger(grid.max) &&
    grid.min >= 1 &&
    grid.max >= grid.min;
  const g = validGrid ? { ...LEGACY_FRAME_GRID, ...grid } : LEGACY_FRAME_GRID;
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_FPS;
  const raw = Math.round(safeSeconds * safeFps);
  const snapped = Math.round((raw - g.offset) / g.step) * g.step + g.offset;
  return Math.min(g.max, Math.max(g.min, snapped));
}

/** Exact duration after the workflow's frame lattice conversion. */
export function effectiveComfyDuration(
  seconds: number,
  mapping: Pick<ComfyWorkflowMapping, "fps" | "frameGrid">,
): { frameCount: number | null; fps: number | null; durationMs: number } {
  const fps = mapping.fps ?? null;
  if (!mapping.frameGrid && !mapping.fps) {
    return { frameCount: null, fps: null, durationMs: Math.max(0, Math.round(seconds * 1000)) };
  }
  const effectiveFps = fps ?? DEFAULT_FPS;
  const frameCount = framesForGrid(seconds, effectiveFps, mapping.frameGrid);
  return {
    frameCount,
    fps: effectiveFps,
    // A frame count describes samples across the clip; the final timestamp is
    // frameCount / fps. Keep integer milliseconds at the module boundary.
    durationMs: Math.max(1, Math.round((frameCount / effectiveFps) * 1000)),
  };
}

/**
 * Snap a pixel size onto the model's grid and scale it down to fit its area
 * ceiling. H3 is trained at 768×1344 = 1,032,192 px; asking for more produces
 * an out-of-distribution latent, so we preserve the aspect ratio and shrink.
 */
export function fitDimensions(
  width: number,
  height: number,
  step?: number,
  maxPixels?: number,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError("width and height must be finite positive numbers");
  }
  const grid = step && Number.isInteger(step) && step > 0 ? step : 1;
  let w = Math.max(grid, Math.round(width / grid) * grid);
  let h = Math.max(grid, Math.round(height / grid) * grid);
  const cap = maxPixels && maxPixels > 0 ? maxPixels : Number.POSITIVE_INFINITY;
  if (w * h > cap) {
    const scale = Math.sqrt(cap / (w * h));
    w = Math.max(grid, Math.floor((w * scale) / grid) * grid);
    h = Math.max(grid, Math.floor((h * scale) / grid) * grid);
  }
  if (w * h > cap) {
    // A degenerate grid (e.g. 32 with a tiny cap) can still overflow; fall back
    // to the largest grid-aligned size that fits by shrinking the long edge.
    while (w * h > cap && (w > grid || h > grid)) {
      if (w >= h) w -= grid;
      else h -= grid;
    }
  }
  return { width: w, height: h };
}

export type LtxTierId = "preview" | "master" | "vertical";

export interface LtxTierConfigRow {
  tier: LtxTierId;
  width: number;
  height: number;
  frames: number;
  steps: number;
  guidance: number;
}

function validTierRow(value: unknown): LtxTierConfigRow {
  if (value == null || typeof value !== "object") {
    throw new TypeError("LTX tier row must be an object");
  }
  const row = value as Record<string, unknown>;
  if (row.tier !== "preview" && row.tier !== "master" && row.tier !== "vertical") {
    throw new RangeError("LTX tier must be preview, master or vertical");
  }
  const positiveNumber = (key: "width" | "height" | "frames" | "steps" | "guidance"): number => {
    const value = row[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`LTX tier ${key} must be a positive finite number`);
    }
    return value;
  };
  const width = positiveNumber("width");
  const height = positiveNumber("height");
  const frames = positiveNumber("frames");
  const steps = positiveNumber("steps");
  const guidance = positiveNumber("guidance");
  if (!Number.isInteger(width) || !Number.isInteger(height) || !Number.isInteger(frames)) {
    throw new RangeError("LTX tier dimensions and frames must be integers");
  }
  return {
    tier: row.tier,
    width,
    height,
    frames,
    steps,
    guidance,
  };
}

/** Serialize the documentation-owned JSONL tier rows for storage/transport. */
export function serializeLtxTierConfigRows(rows: readonly LtxTierConfigRow[]): string {
  if (rows.length === 0) throw new RangeError("at least one LTX tier row is required");
  return rows.map((row) => JSON.stringify(validTierRow(row))).join("\n");
}

/** Parse and validate the JSONL tier rows without silently accepting bad config. */
export function parseLtxTierConfigRows(text: string): LtxTierConfigRow[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) throw new RangeError("at least one LTX tier row is required");
  return lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch (error) {
      throw new SyntaxError(`invalid LTX tier row ${index + 1}: ${String(error)}`);
    }
    return validTierRow(value);
  });
}

function isLtxDurationFallbackNode(node: ComfyNode): boolean {
  return LTX_DURATION_NODE_TYPES.has(node.class_type);
}

export interface ComfyWorkflowProbe {
  mapping: ComfyWorkflowMapping;
  workflowHash: string;
  mappingHash: string;
  promptStage: ComfyWorkflowMapping["promptStage"];
  supportedModes: ComfyWorkflowMapping["supportedModes"];
  errors: string[];
}

/**
 * Probe a graph before advertising it as a local production capability. The
 * probe is pure and deterministic; a graph with no usable save node or no
 * prompt input remains unadmitted and must not be exposed as a local model.
 */
export function probeComfyWorkflow(graph: ComfyGraph): ComfyWorkflowProbe {
  const mapping = analyzeComfyWorkflow(graph);
  const errors: string[] = [];
  if (!mapping.outputNodeId) errors.push("output_node_missing");
  if (!mapping.promptPath) errors.push("prompt_input_missing");
  if (mapping.kind === "video" && !mapping.outputNodeId) errors.push("video_output_missing");
  if (mapping.kind === "video" && mapping.dimensionPaths.length === 0) {
    errors.push("video_dimensions_missing");
  }
  return {
    mapping,
    workflowHash: mapping.workflowHash,
    mappingHash: mapping.mappingHash,
    promptStage: mapping.promptStage,
    supportedModes: mapping.supportedModes,
    errors,
  };
}

/** Detect injection points from a ComfyUI API-format graph. Deterministic. */
export function analyzeComfyWorkflow(graph: ComfyGraph): ComfyWorkflowMapping {
  const ids = Object.keys(graph)
    .filter((id) => graph[id]?.class_type)
    .sort((a, b) => Number(a) - Number(b));

  const imagePaths: string[] = [];
  const audioPaths: string[] = [];
  const clipPositive: string[] = [];
  const clipNegative: string[] = [];
  const seedPaths: string[] = [];
  const dimensionPaths: { width: string; height: string }[] = [];
  let durationPath: string | undefined;
  let frameLengthPath: string | undefined;
  let ltxDurationFallbackPath: string | undefined;
  let fps: number | undefined;
  let outputNodeId: string | undefined;
  let outputRank = OUTPUT_PRIORITY.length;
  let sawVideoOutput = false;

  for (const id of ids) {
    const node = graph[id];
    if (!node) continue;
    const cls = node.class_type;

    if (cls === "LoadImage") imagePaths.push(`${id}.inputs.image`);
    else if (/LoadAudio/i.test(cls)) audioPaths.push(`${id}.inputs.audio`);
    else if (cls === "CLIPTextEncode") {
      (NEGATIVE_RE.test(title(node)) ? clipNegative : clipPositive).push(`${id}.inputs.text`);
    } else if (cls === "INTConstant" || cls === "PrimitiveInt") {
      // A standalone integer constant feeding seconds / frames / fps.
      const t = title(node);
      if (fps === undefined && FPS_RE.test(t)) fps = constValue(node);
      else if (!frameLengthPath && FRAMES_RE.test(t)) frameLengthPath = `${id}.inputs.value`;
      else if (!durationPath && SECONDS_RE.test(t)) durationPath = `${id}.inputs.value`;
    }

    // Pixel size: Empty*/Latent nodes carry the output width+height as literals.
    if (/Empty|Latent/i.test(cls)) {
      const w = numericInput(node, "width");
      const h = numericInput(node, "height");
      if (w !== undefined && h !== undefined) {
        dimensionPaths.push({ width: `${id}.inputs.width`, height: `${id}.inputs.height` });
      }
      // Video latents express their span as a literal `length` (frame count).
      if (!frameLengthPath && typeof node.inputs.length === "number") {
        frameLengthPath = `${id}.inputs.length`;
      }
      // The placed LTX workflow may link length through a math chain rather
      // than expose a literal. The whitelist fallback deliberately targets
      // only its latent node; when the chain already exposed a named frame
      // source, keep that source so submitting does not sever the graph edge.
      if (isLtxDurationFallbackNode(node) && "length" in node.inputs) {
        if (!frameLengthPath) frameLengthPath = `${id}.inputs.length`;
        if (!ltxDurationFallbackPath) ltxDurationFallbackPath = frameLengthPath;
      }
    }
    // An inline fps/frame_rate widget (CreateVideo, VHS_VideoCombine, …).
    if (fps === undefined) {
      fps = numericInput(node, "fps") ?? numericInput(node, "frame_rate");
    }

    if ("seed" in node.inputs && typeof node.inputs.seed === "number") {
      seedPaths.push(`${id}.inputs.seed`);
    }
    if ("noise_seed" in node.inputs && typeof node.inputs.noise_seed === "number") {
      seedPaths.push(`${id}.inputs.noise_seed`);
    }

    const rank = OUTPUT_PRIORITY.indexOf(cls);
    const usableOutput = rank !== -1 && outputNodeHasInput(node);
    if (usableOutput && rank < outputRank) {
      outputRank = rank;
      outputNodeId = id;
    }
    if (
      usableOutput &&
      (cls === "SaveVideo" || cls === "CreateVideo" || cls === "VHS_VideoCombine")
    ) {
      sawVideoOutput = true;
    }
  }

  // Prefer an explicit seconds node regardless of numeric node ordering. Only
  // use the LTX whitelist path after the complete graph has been inspected.
  if (!durationPath) durationPath = ltxDurationFallbackPath;

  // MiniMax H3 takes over the graph: its own conditioning node owns the prompt,
  // the frame count, and the pixel size, and its reference inputs are edges.
  const h3NodeId = ids.find((id) => {
    const cls = graph[id]?.class_type ?? "";
    return cls === H3_IMAGE_TO_VIDEO || cls === H3_REFERENCE_TO_VIDEO;
  });
  const h3 = h3NodeId ? detectMiniMaxH3(graph, h3NodeId) : undefined;

  if (h3) {
    // The H3 node's own length is authoritative — a workflow may feed it
    // through a seconds→frames math chain, which we deliberately bypass.
    if (h3.lengthPath) frameLengthPath = h3.lengthPath;
    if (!durationPath) {
      durationPath = secondsPathForFrameChain(graph, h3.nodeId);
    }
    if (h3.widthPath && h3.heightPath) {
      dimensionPaths.unshift({ width: h3.widthPath, height: h3.heightPath });
    }
    if (fps === undefined) fps = H3_FPS;
    // Do NOT force sawVideoOutput here: an H3 node only means "MiniMax H3 owns
    // the conditioning," not "this graph outputs video" — a first-frame H3
    // workflow can terminate in SaveImage instead of SaveVideo/CreateVideo.
    // kind stays driven by the actual output node detected during the node
    // walk above.
  }

  // Loaders that feed H3 edges are NOT generic reference slots: billing them as
  // identity_ref would make the template's own sample images mandatory.
  const h3LoaderIds = new Set(h3?.slots.map((slot) => slot.loader?.nodeId ?? "") ?? []);
  if (h3) {
    for (const id of ids) {
      if (graph[id]?.class_type !== H3_ADD_GUIDE) continue;
      for (const key of ["image", "audio"]) {
        const loader = loaderForInput(graph, id, key, key === "audio" ? "audio" : "image");
        if (loader) h3LoaderIds.add(loader.nodeId);
      }
    }
  }
  const genericImagePaths = h3
    ? imagePaths.filter((p) => !h3LoaderIds.has(p.split(".")[0] ?? ""))
    : imagePaths;
  const genericAudioPaths = h3
    ? audioPaths.filter((p) => !h3LoaderIds.has(p.split(".")[0] ?? ""))
    : audioPaths;

  const imageSlots = detectFrameImageSlots(graph, genericImagePaths);
  function buildSupportedModes(
    h3: H3Detection | undefined,
    imageSlots: ComfyImageSlot[] | undefined,
    genericImagePaths: string[],
  ): GenerationMode[] {
    if (h3) {
      if (h3.task === "fl2va") {
        const modes: GenerationMode[] = ["text"];
        if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "first_frame"))
          modes.push("first");
        if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "last_frame")) modes.push("last");
        if (
          h3.slots.some((slot: ComfyLinkSlot) => slot.role === "first_frame") &&
          h3.slots.some((slot: ComfyLinkSlot) => slot.role === "last_frame")
        ) {
          modes.push("first_last");
        }
        return modes;
      }
      const modes: GenerationMode[] = ["text"];
      if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "identity_ref"))
        modes.push("reference");
      if (h3.slots.some((slot: ComfyLinkSlot) => slot.role === "motion_video")) {
        modes.push("edit");
        modes.push("extend");
      }
      return modes;
    }
    if (
      imageSlots?.some(
        (slot: ComfyImageSlot) => slot.role === "first_frame" || slot.role === "last_frame",
      )
    ) {
      return ["text", "first", "last", "first_last"];
    }
    if (genericImagePaths.length > 0) {
      return ["text", "reference"];
    }
    return ["text"];
  }

  const supportedModes = buildSupportedModes(h3, imageSlots, genericImagePaths);
  const mapping: Omit<ComfyWorkflowMapping, "workflowHash" | "mappingHash"> = {
    kind: sawVideoOutput ? "video" : "image",
    imagePaths: genericImagePaths,
    ...(imageSlots ? { imageSlots } : {}),
    audioPaths: genericAudioPaths,
    promptPath: h3?.promptPath ?? clipPositive[0],
    promptStage: h3 ? "h3_rewrite" : "creative_instruction",
    supportedModes: supportedModes as GenerationMode[],
    // H3 is CFG-distilled: it has no negative conditioning input to fill.
    negativePromptPath: h3 ? undefined : clipNegative[0],
    durationPath,
    frameLengthPath,
    ...(fps !== undefined ? { fps } : {}),
    dimensionPaths,
    seedPaths,
    outputNodeId,
    referenceChain: detectReferenceChain(graph, genericImagePaths.length),
    ...(h3
      ? {
          linkSlots: h3.slots,
          frameGrid: H3_FRAME_GRID,
          dimensionStep: H3_DIMENSION_STEP,
          maxPixels: H3_MAX_PIXELS,
          generatesAudio: true,
          h3Task: h3.task,
        }
      : {}),
  };
  const workflowHash = defaultStableHash(stableJson(graph));
  const mappingHash = defaultStableHash(stableJson(mapping));
  return { ...mapping, workflowHash, mappingHash };
}

/**
 * MiniMax H3 reference/keyframe inputs are typed IMAGE/AUDIO, so a value is a
 * graph EDGE, never a filename. Resolve the loader node already wired to an
 * input (LoadImage for frames, LoadAudio/VHS_LoadVideo for sound/clips) so the
 * engine can reuse it instead of grafting a duplicate.
 */
function loaderForInput(
  graph: ComfyGraph,
  nodeId: string,
  inputKey: string,
  kind: "image" | "video" | "audio",
): { nodeId: string; widgetKey: string } | undefined {
  const start = linkTarget(graph[nodeId]?.inputs[inputKey]);
  if (!start) return undefined;
  const wanted =
    kind === "audio" ? /^LoadAudio/i : kind === "video" ? /^(?:VHS_)?LoadVideo/i : /^LoadImage$/i;
  const widgetKey = kind === "audio" ? "audio" : kind === "video" ? "video" : "image";
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id) || !graph[id]) continue;
    seen.add(id);
    if (wanted.test(graph[id]?.class_type ?? "")) return { nodeId: id, widgetKey };
    for (const v of Object.values(graph[id]?.inputs ?? {})) {
      const t = linkTarget(v);
      if (t) stack.push(t);
    }
  }
  return undefined;
}

/**
 * Build one edge slot, attaching the loader the graph already wires to it (so
 * the engine reuses that node rather than grafting a duplicate).
 */
function linkSlot(
  graph: ComfyGraph,
  base: Omit<ComfyLinkSlot, "required" | "loader">,
): ComfyLinkSlot {
  const inputKey = base.path.split(".inputs.")[1] ?? "";
  const nodeId = base.path.split(".")[0] ?? "";
  const loader = inputKey ? loaderForInput(graph, nodeId, inputKey, base.kind) : undefined;
  return { ...base, required: false, ...(loader ? { loader } : {}) };
}

interface H3Detection {
  nodeId: string;
  task: "fl2va" | "ref2va";
  promptPath?: string;
  widthPath?: string;
  heightPath?: string;
  lengthPath?: string;
  slots: ComfyLinkSlot[];
}

/**
 * Read one MiniMax H3 conditioning node: prompt widget, frame count, pixel
 * size, and every keyframe/reference edge it accepts. Reference groups are
 * ComfyUI `Autogrow` inputs, expanded to `<group>.<prefix><index>`; we expose
 * the model's full documented capacity (9 images / 3 clips / 3 audio) because
 * every entry is optional and the engine only ever fills what was supplied.
 */
function detectMiniMaxH3(graph: ComfyGraph, nodeId: string): H3Detection {
  const node = graph[nodeId];
  const inputs = node?.inputs ?? {};
  const task = node?.class_type === H3_REFERENCE_TO_VIDEO ? "ref2va" : "fl2va";
  const slots: ComfyLinkSlot[] = [];

  if (task === "fl2va") {
    // An input edge is capability evidence. Do not advertise a first/last
    // mode for an export with no corresponding slot; otherwise runtime would
    // claim a mode it cannot wire into this graph.
    for (const [key, role] of [
      ["first_frame", "first_frame"],
      ["last_frame", "last_frame"],
    ] as const) {
      if (!(key in inputs)) continue;
      slots.push(
        linkSlot(graph, { path: `${nodeId}.inputs.${key}`, field: key, role, kind: "image" }),
      );
    }
  } else {
    for (const g of H3_AUTOGROW_GROUPS) {
      // Discover the key shape from what the export actually contains
      // ("ref_images.ref_image_0", or a flattened "ref_image_0"), then expose
      // the model's full capacity using that same shape.
      const sample = Object.keys(inputs).find((key) => g.re.test(key));
      if (!sample) continue;
      const prefix = sample.replace(/\d+$/, "");
      for (let i = 0; i < g.max; i += 1) {
        const key = `${prefix}${i}`;
        slots.push(
          linkSlot(graph, {
            path: `${nodeId}.inputs.${key}`,
            field: key,
            role: g.role,
            kind: g.kind,
          }),
        );
      }
    }
  }

  // A widget the author left inline is written in place; a widget fed by a
  // primitive node is written at the SOURCE so the rest of the graph (preview
  // notes, downstream switch nodes) stays consistent. Either way the value
  // lands on the H3 node, because these inputs accept literals as well as links.
  const isOfKind = (value: unknown, kind: "string" | "number"): boolean =>
    kind === "string" ? typeof value === "string" : typeof value === "number";
  const scalarPath = (key: "prompt" | "width" | "height", kind: "string" | "number") => {
    if (!(key in inputs)) return undefined;
    const raw = inputs[key];
    if (isOfKind(raw, kind)) return `${nodeId}.inputs.${key}`;
    const up = linkTarget(raw);
    if (up && isOfKind(graph[up]?.inputs?.value, kind)) return `${up}.inputs.value`;
    return `${nodeId}.inputs.${key}`;
  };

  return {
    nodeId,
    task,
    ...{ promptPath: scalarPath("prompt", "string") },
    ...{ widthPath: scalarPath("width", "number") },
    ...{ heightPath: scalarPath("height", "number") },
    ...("length" in inputs ? { lengthPath: `${nodeId}.inputs.length` } : {}),
    slots,
  };
}

/**
 * The seconds node behind a seconds→frames math chain, when the H3 `length`
 * input is fed by one. Writing seconds there keeps the graph's own arithmetic
 * consistent even though the engine also writes the snapped frame count.
 */
function secondsPathForFrameChain(graph: ComfyGraph, nodeId: string): string | undefined {
  const target = linkTarget(graph[nodeId]?.inputs.length);
  if (!target) return undefined;
  if (!SEC_TO_FRAME_CLASSES.has(graph[target]?.class_type ?? "")) return undefined;
  for (const [key, value] of Object.entries(graph[target]?.inputs ?? {})) {
    if (typeof value === "number" && value > 0 && value <= 60) {
      return `${target}.inputs.${key}`;
    }
    const up = linkTarget(value);
    if (up && typeof graph[up]?.inputs?.value === "number") return `${up}.inputs.value`;
  }
  return undefined;
}

const FIRST_FRAME_TITLE_RE = /first|start|begin|首帧|起始/i;
const LAST_FRAME_TITLE_RE = /last|end|final|尾帧|结束/i;

/**
 * Recognize role-aware first/last-frame workflows without depending on node ids.
 * A partial match is rejected so an ordinary multi-image workflow keeps its
 * established fill-every-slot contract instead of being heuristically retyped.
 */
function detectFrameImageSlots(
  graph: ComfyGraph,
  imagePaths: readonly string[],
): ComfyImageSlot[] | undefined {
  const slots = imagePaths.map((path, index) => {
    const nodeId = path.split(".")[0] ?? "";
    const title = graph[nodeId]?._meta?.title ?? "";
    const role = FIRST_FRAME_TITLE_RE.test(title)
      ? "first_frame"
      : LAST_FRAME_TITLE_RE.test(title)
        ? "last_frame"
        : "identity_ref";
    return {
      path,
      field: `comfy_image_${index}`,
      role,
      required: role === "first_frame",
    } satisfies ComfyImageSlot;
  });
  const hasFirst = slots.some((slot) => slot.role === "first_frame");
  const hasLast = slots.some((slot) => slot.role === "last_frame");
  return hasFirst && hasLast ? slots : undefined;
}

const SAMPLER_CLASSES = ["KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"];
const IMAGE_LOADER_CLASSES = ["LoadImage", "easy loadImageBase64"];

/** A node input shaped like a graph edge `[nodeId, slot]` → the source node id. */
function linkTarget(value: unknown): string | undefined {
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
}

/**
 * Walk the conditioning input backwards from `startId`, collecting the
 * ReferenceLatent rungs down to the base CLIPTextEncode. Returns the rungs in
 * by-count order: index 0 = base (no images), index k = the terminal to feed
 * the sampler when k reference images are used.
 */
function conditioningLadder(graph: ComfyGraph, startId: string | undefined): string[] {
  const rungs: string[] = [];
  const seen = new Set<string>();
  let cur = startId;
  while (cur && graph[cur] && !seen.has(cur)) {
    seen.add(cur);
    rungs.push(cur);
    if (graph[cur]?.class_type !== "ReferenceLatent") break;
    cur = linkTarget(graph[cur]?.inputs.conditioning);
  }
  return rungs.reverse();
}

/** From a ReferenceLatent's latent input, find the image-loader feeding it. */
function loaderForRung(graph: ComfyGraph, rungId: string): string | undefined {
  const start = linkTarget(graph[rungId]?.inputs.latent);
  if (!start) return undefined;
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || seen.has(id) || !graph[id]) continue;
    seen.add(id);
    if (IMAGE_LOADER_CLASSES.includes(graph[id]?.class_type ?? "")) return id;
    for (const v of Object.values(graph[id]?.inputs ?? {})) {
      const t = linkTarget(v);
      if (t) stack.push(t);
    }
  }
  return undefined;
}

/**
 * Detect the additive ReferenceLatent ladder (see ComfyReferenceChain). Returns
 * undefined unless the positive/negative chains, image loaders and capacity all
 * line up — so a plain LoadImage workflow (no ladder) is left to the
 * fill-every-slot path.
 */
function detectReferenceChain(
  graph: ComfyGraph,
  capacity: number,
): ComfyReferenceChain | undefined {
  if (capacity === 0) return undefined;
  const samplerNodeId = Object.keys(graph)
    .filter((id) => SAMPLER_CLASSES.includes(graph[id]?.class_type ?? ""))
    .find((id) => {
      const inp = graph[id]?.inputs ?? {};
      return linkTarget(inp.positive) && linkTarget(inp.negative);
    });
  if (!samplerNodeId) return undefined;

  const sampler = graph[samplerNodeId];
  if (!sampler) return undefined;
  const positiveByCount = conditioningLadder(graph, linkTarget(sampler.inputs.positive));
  const negativeByCount = conditioningLadder(graph, linkTarget(sampler.inputs.negative));

  // Exactly `capacity` rungs above each base, both chains equal depth.
  if (positiveByCount.length !== capacity + 1) return undefined;
  if (negativeByCount.length !== capacity + 1) return undefined;

  const imageLoaders: string[] = [];
  for (let k = 1; k <= capacity; k += 1) {
    const loader = loaderForRung(graph, positiveByCount[k] ?? "");
    if (!loader) return undefined;
    imageLoaders.push(loader);
  }

  return {
    samplerNodeId,
    positiveKey: "positive",
    negativeKey: "negative",
    positiveByCount,
    negativeByCount,
    imageLoaders,
  };
}

/** Drop every node not reachable from the output, following graph edges. */
function pruneUnreachable(graph: ComfyGraph, outputNodeId?: string): void {
  if (!outputNodeId || !graph[outputNodeId]) return;
  const keep = new Set<string>();
  const stack = [outputNodeId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (!id || keep.has(id) || !graph[id]) continue;
    keep.add(id);
    for (const v of Object.values(graph[id]?.inputs ?? {})) {
      const t = linkTarget(v);
      if (t) stack.push(t);
    }
  }
  for (const id of Object.keys(graph)) if (!keep.has(id)) delete graph[id];
}

/**
 * A ComfyUI workflow's input contract. Capacity is the LoadImage count. The
 * floor depends on the topology: a ReferenceLatent-ladder workflow ADAPTS down
 * to text→image, so references are optional (min 0). A plain LoadImage workflow
 * can't drop a slot — every LoadImage feeds the output and ComfyUI rejects any
 * with a missing file — so all are required (min = capacity), failing fast with
 * a clear message instead of a raw 400.
 */
export function inputContractFromComfy(mapping: ComfyWorkflowMapping): InputContract {
  const capacity = mapping.imagePaths.length;
  const adaptable = mapping.referenceChain !== undefined;
  const audioCapacity = mapping.audioPaths.length;
  const linkSlots = mapping.linkSlots ?? [];
  /** physical slots of a given (role, kind) on the H3 node */
  const countOf = (role: string, kind?: string): number =>
    linkSlots.filter((s) => s.role === role && (kind === undefined || s.kind === kind)).length;
  // H3 ref images accept identity AND style material — both land in the same
  // ref_image_N slots, appended in that order and capped by the real capacity.
  const refImageCapacity = countOf("identity_ref", "image");
  const motionCapacity = countOf("motion_video");
  const linkAudioCapacity = countOf("audio_follow");
  return InputContractSchema.parse({
    kind: mapping.kind,
    // H3 renders its own soundtrack in the same forward pass — no separate
    // audio request, and nothing to toggle.
    audio: mapping.generatesAudio === true,
    // Expose a negative slot only when the workflow actually has a negative CLIP
    // node, so the projector forwards the suppression prompt to runComfyJob.
    scalarFields: mapping.negativePromptPath ? { negative: "negative" } : {},
    slots: [
      // ── MiniMax H3 edge inputs ──
      ...(countOf("first_frame") > 0
        ? [
            {
              role: "first_frame",
              required: false,
              min: 0,
              max: countOf("first_frame"),
              field: "first_frame",
              as: "url",
            },
          ]
        : []),
      ...(countOf("last_frame") > 0
        ? [
            {
              role: "last_frame",
              required: false,
              min: 0,
              max: countOf("last_frame"),
              field: "last_frame",
              as: "url",
            },
          ]
        : []),
      ...(refImageCapacity > 0
        ? [
            {
              role: "identity_ref",
              required: false,
              min: 0,
              max: refImageCapacity,
              field: "images",
              as: "url_array",
            },
            {
              role: "style_ref",
              required: false,
              min: 0,
              max: refImageCapacity,
              field: "style_images",
              as: "url_array",
            },
          ]
        : []),
      ...(motionCapacity > 0
        ? [
            {
              role: "motion_video",
              required: false,
              min: 0,
              max: motionCapacity,
              field: "motion_videos",
              as: "url_array",
            },
          ]
        : []),
      ...(linkAudioCapacity > 0
        ? [
            {
              role: "audio_follow",
              required: false,
              min: 0,
              max: linkAudioCapacity,
              field: "audio",
              as: "url_array",
            },
          ]
        : []),
      // ── classic LoadImage / LoadAudio workflows ──
      ...(mapping.imageSlots
        ? mapping.imageSlots.map((slot) => ({
            role: slot.role,
            required: slot.required,
            min: slot.required ? 1 : 0,
            max: 1,
            field: slot.field,
            as: "url",
          }))
        : capacity > 0
          ? [
              {
                role: "identity_ref",
                required: !adaptable,
                min: adaptable ? 0 : capacity,
                max: capacity,
                field: "images",
                as: "url_array",
              },
            ]
          : []),
      // Audio-driven (lipsync) is optional and engine-driven: a clip is sent
      // only when the request actually supplies one, rather than forcing a
      // fixed on/off. On an H3 graph the "audio" field already means the
      // omni-reference soundtrack, so the classic slot moves aside.
      ...(audioCapacity > 0
        ? [
            {
              role: "audio_follow",
              required: false,
              min: 0,
              max: audioCapacity,
              field: linkAudioCapacity > 0 ? "driving_audio" : "audio",
              as: "url_array",
            },
          ]
        : []),
    ],
  });
}

/** Set a dotted node-input path ("10.inputs.image") on a graph clone. */
export function setByPath(graph: ComfyGraph, path: string, value: unknown): void {
  const keys = path.split(".");
  let cursor: Record<string, unknown> = graph as unknown as Record<string, unknown>;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const key = keys[i];
    if (key === undefined) return;
    const next = cursor[key];
    if (next == null || typeof next !== "object") return;
    cursor = next as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (last !== undefined) cursor[last] = value;
}

export type H3WeightDType = "default" | "fp8_e4m3fn" | "fp8_e4m3fn_fast" | "fp8_e5m2";

export interface ComfyInjectValues {
  prompt?: string;
  /** suppression prompt for the workflow's negative CLIP node, when present */
  negativePrompt?: string;
  /** uploaded ComfyUI filenames, in reference order */
  imageNames?: string[];
  /** uploaded driving-audio filenames for audio-driven (lipsync) workflows */
  audioNames?: string[];
  /**
   * Uploaded filenames by MiniMax H3 link-slot field. These are wired to the
   * graph as EDGES (a loader node is grafted or reused), not written as widget
   * values. Fields: first_frame, last_frame, ref_images…, ref_audios…
   */
  linkValues?: Record<string, string[]>;
  /** clip length in seconds; goes to the 秒数 node and (as frames) the length node */
  durationSec?: number;
  /** deployment-selected H3 loader precision; default preserves the workflow value */
  h3WeightDType?: H3WeightDType;
  /** output pixel size, computed from the project ratio + resolution */
  width?: number;
  height?: number;
  seed?: number;
  /** D-005 frame-rate policy: "24fps" forces 24 fps in the frame math and any
   * workflow fps widget; "provider_native" keeps the workflow's own value. */
  frameRatePolicy?: "provider_native" | "24fps";
}

function isMissingWorkflowInput(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/**
 * H3 API exports from some ComfyUI versions omit widget values that are
 * required by the server-side node schema. Restore only deterministic H3
 * defaults before queueing; user-supplied prompts, frames, dimensions and
 * duration remain owned by the normal injection path.
 */
function fillH3WidgetDefaults(
  graph: ComfyGraph,
  mapping: ComfyWorkflowMapping,
  h3WeightDType?: H3WeightDType,
): void {
  if (!mapping.h3Task) return;

  for (const node of Object.values(graph)) {
    const inputs = node.inputs;
    if (node.class_type === "CLIPLoader" && isMissingWorkflowInput(inputs.type)) {
      const clipName = typeof inputs.clip_name === "string" ? inputs.clip_name : "";
      inputs.type = /minimax_h3/i.test(clipName) ? "minimax" : "stable_diffusion";
    }
    if (node.class_type === "UNETLoader") {
      if (
        h3WeightDType &&
        (isMissingWorkflowInput(inputs.weight_dtype) || inputs.weight_dtype === "default")
      ) {
        inputs.weight_dtype = h3WeightDType;
      } else if (isMissingWorkflowInput(inputs.weight_dtype)) {
        inputs.weight_dtype = "default";
      }
    }
    if (node.class_type === "KSamplerSelect" && isMissingWorkflowInput(inputs.sampler_name)) {
      inputs.sampler_name = "res_multistep";
    }
    if (node.class_type === "BasicScheduler") {
      if (isMissingWorkflowInput(inputs.scheduler)) inputs.scheduler = "simple";
      if (isMissingWorkflowInput(inputs.denoise)) inputs.denoise = 1;
    }
    if (node.class_type === "CreateVideo" && isMissingWorkflowInput(inputs.fps)) {
      inputs.fps = mapping.fps ?? 24;
    }
    if (node.class_type === "SaveVideo" && isMissingWorkflowInput(inputs.format)) {
      inputs.format = "auto";
    }
  }

  const primitiveClasses = new Set(["PrimitiveBoolean", "PrimitiveFloat", "PrimitiveInt"]);
  for (const node of Object.values(graph)) {
    if (node.class_type !== "ComfySwitchNode") continue;
    const branchIds = ["on_false", "on_true"]
      .map((key) => linkTarget(node.inputs[key]))
      .filter((id): id is string => Boolean(id));
    const sourceValue = branchIds
      .map((id) => graph[id]?.inputs.value)
      .find((value) => !isMissingWorkflowInput(value));
    if (sourceValue === undefined) continue;
    for (const id of branchIds) {
      const branch = graph[id];
      if (
        branch &&
        primitiveClasses.has(branch.class_type) &&
        isMissingWorkflowInput(branch.inputs.value)
      ) {
        branch.inputs.value = sourceValue;
      }
    }
  }

  for (const node of Object.values(graph)) {
    if (!primitiveClasses.has(node.class_type) || !isMissingWorkflowInput(node.inputs.value)) {
      continue;
    }
    node.inputs.value =
      node.class_type === "PrimitiveBoolean" ? false : node.class_type === "PrimitiveFloat" ? 1 : 1;
  }
}

/**
 * Produce a submit-ready graph clone with the engine's values injected at the
 * detected points. Images must already be uploaded (names, not paths).
 */
export function applyWorkflowInputs(
  graph: ComfyGraph,
  mapping: ComfyWorkflowMapping,
  values: ComfyInjectValues,
): ComfyGraph {
  const clone = structuredClone(graph);
  fillH3WidgetDefaults(clone, mapping, values.h3WeightDType);
  if (values.prompt && mapping.promptPath) setByPath(clone, mapping.promptPath, values.prompt);
  if (values.negativePrompt && mapping.negativePromptPath) {
    setByPath(clone, mapping.negativePromptPath, values.negativePrompt);
  }

  // MiniMax H3 reference/keyframe edges — before the classic path, so an H3
  // graph never inherits the template's own sample images.
  const linkValues = values.linkValues ?? {};
  for (const slot of mapping.linkSlots ?? []) {
    const supplied = linkValues[slot.field] ?? [];
    const name = supplied[0];
    if (!name) {
      // Sever the slot: a leftover link would inject the workflow author's
      // demo image/audio into the user's generation.
      deleteInput(clone, slot.path);
      continue;
    }
    wireLinkSlot(clone, slot, name);
  }

  const names = values.imageNames ?? [];
  const chain = mapping.referenceChain;
  if (chain) {
    // Adaptive ladder: wire the sampler to the rung matching the supplied
    // count, fill only those loaders, and drop the unused groups so a 3-image
    // workflow runs as text→image (0), single, double, or triple reference.
    const n = Math.min(names.length, chain.imageLoaders.length);
    setByPath(clone, `${chain.samplerNodeId}.inputs.${chain.positiveKey}`, [
      chain.positiveByCount[n],
      0,
    ]);
    setByPath(clone, `${chain.samplerNodeId}.inputs.${chain.negativeKey}`, [
      chain.negativeByCount[n],
      0,
    ]);
    for (let i = 0; i < n; i += 1) {
      const node = clone[chain.imageLoaders[i] ?? ""];
      const name = names[i];
      if (!node || !name) continue;
      if (node.class_type === "easy loadImageBase64") node.inputs.base64_data = name;
      else node.inputs.image = name;
    }
  } else {
    for (let i = 0; i < mapping.imagePaths.length; i += 1) {
      const path = mapping.imagePaths[i];
      const name = names[i];
      // Do not leave a template's demo filename in a submit clone. Runtime
      // projection rejects missing required slots; this guard also keeps
      // direct callers from accidentally submitting stale sample media.
      if (path) setByPath(clone, path, name ?? "");
    }
  }

  // Audio-driven (lipsync): wire uploaded driving clips into LoadAudio nodes.
  const audioNames = values.audioNames ?? [];
  for (let i = 0; i < audioNames.length; i += 1) {
    const path = mapping.audioPaths[i];
    const name = audioNames[i];
    if (path && name) setByPath(clone, path, name);
  }

  // Pixel size: overwrite the sample workflow's placeholder width/height with
  // the project-derived dimensions on every Empty/Latent node, snapped to the
  // model's grid (H3: 32) and scaled down to fit its trained pixel area.
  if (values.width !== undefined && values.height !== undefined) {
    const { width, height } = fitDimensions(
      values.width,
      values.height,
      mapping.dimensionStep,
      mapping.maxPixels,
    );
    for (const dim of mapping.dimensionPaths) {
      setByPath(clone, dim.width, width);
      setByPath(clone, dim.height, height);
    }
  }

  // Duration → seconds node verbatim; AND (separately) → a frame-length node as
  // a 4n+1 frame count using the workflow's own fps. A graph may expose either,
  // both, or neither. D-005: the "24fps" policy forces 24 fps in the frame
  // math; "provider_native" keeps the workflow's declared value untouched.
  const effectiveFps = values.frameRatePolicy === "24fps" ? 24 : (mapping.fps ?? DEFAULT_FPS);
  if (values.durationSec !== undefined) {
    if (mapping.durationPath) setByPath(clone, mapping.durationPath, values.durationSec);
    if (mapping.frameLengthPath) {
      setByPath(
        clone,
        mapping.frameLengthPath,
        framesForGrid(values.durationSec, effectiveFps, mapping.frameGrid),
      );
    }
  }
  if (values.seed !== undefined) {
    for (const path of mapping.seedPaths) setByPath(clone, path, values.seed);
  }
  // D-005: "24fps" also pins any workflow fps widget so the rendered clip's
  // declared rate matches the frame math; provider_native leaves it alone.
  if (values.frameRatePolicy === "24fps") {
    for (const node of Object.values(clone)) {
      if (
        node.class_type === "CreateVideo" &&
        (isMissingWorkflowInput(node.inputs.fps) || typeof node.inputs.fps === "number")
      ) {
        node.inputs.fps = 24;
      }
    }
  }
  // Pruning last keeps the sampler (and its seed) but removes the now-orphaned
  // reference groups — the same minimal graph the reference vendor builds.
  if (chain || mapping.linkSlots?.length) pruneUnreachable(clone, mapping.outputNodeId);
  return clone;
}

const VIDEO_FILE_RE = /\.(mp4|mov|webm|mkv|avi|m4v|gif)$/i;

/**
 * Point one H3 edge input at an uploaded file. Reuses the loader the workflow
 * already wires when it is the right class; otherwise grafts a fresh
 * LoadImage/LoadAudio node. Reference-video slots are only filled when the
 * graph already has a loader that can play a clip — we never guess at a custom
 * video-loader pack being installed.
 */
function wireLinkSlot(clone: ComfyGraph, slot: ComfyLinkSlot, name: string): void {
  const existing = slot.loader ? clone[slot.loader.nodeId] : undefined;
  // The workflow's declared slot kind is authoritative. URL extensions are
  // unreliable for signed/opaque object URLs and must never turn a video edge
  // into an image loader (or vice versa).
  if (slot.kind === "video") {
    if (existing && "video" in (existing.inputs ?? {})) {
      existing.inputs.video = name;
      writeInput(clone, slot.path, [slot.loader?.nodeId, 0]);
    } else {
      deleteInput(clone, slot.path);
    }
    return;
  }

  const mediaPath = name.split(/[?#]/, 1)[0] ?? name;
  const isVideoFile = VIDEO_FILE_RE.test(mediaPath) || /^data:video\//i.test(name);
  if (isVideoFile) {
    // Image/audio slots cannot safely consume a video payload. Sever the
    // input and let the caller surface the missing required slot.
    deleteInput(clone, slot.path);
    return;
  }

  const widgetKey = slot.kind === "audio" ? "audio" : "image";
  const wantedClass = slot.kind === "audio" ? "LoadAudio" : "LoadImage";
  if (existing && existing.class_type === wantedClass) {
    existing.inputs[widgetKey] = name;
    writeInput(clone, slot.path, [slot.loader?.nodeId, 0]);
    return;
  }
  const id = nextNodeId(clone);
  clone[id] = {
    class_type: wantedClass,
    inputs: { [widgetKey]: name },
    _meta: { title: `MarkArtLand ${slot.role} input` },
  };
  writeInput(clone, slot.path, [id, 0]);
}

/**
 * Write a node input by path. Everything after `.inputs.` is ONE flat key:
 * ComfyUI's API format stores MiniMax H3's autogrow references as
 * `"ref_images.ref_image_0"`, not as a nested object.
 */
function writeInput(graph: ComfyGraph, path: string, value: unknown): void {
  const nodeId = path.slice(0, path.indexOf(".inputs."));
  const key = path.slice(path.indexOf(".inputs.") + ".inputs.".length);
  const node = nodeId && key ? graph[nodeId] : undefined;
  if (!node) return;
  node.inputs[key] = value;
}

/** Remove a node input by path (flat key — see {@link writeInput}). */
function deleteInput(graph: ComfyGraph, path: string): void {
  const at = path.indexOf(".inputs.");
  if (at === -1) return;
  const nodeId = path.slice(0, at);
  const key = path.slice(at + ".inputs.".length);
  if (!nodeId || !key) return;
  const inputs = graph[nodeId]?.inputs;
  if (inputs) delete inputs[key];
}

/** A free node id above every id already in the graph. */
function nextNodeId(graph: ComfyGraph): string {
  let max = 0;
  for (const key of Object.keys(graph)) {
    const n = Number(key);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return String(max + 1);
}

/** Remove a dotted node-input path ("10.inputs.ref_images.ref_image_0"). */
function deleteByPath(graph: ComfyGraph, path: string): void {
  const keys = path.split(".");
  if (keys.length < 2) return;
  const last = keys.pop();
  if (last === undefined) return;
  let cursor: Record<string, unknown> = graph as unknown as Record<string, unknown>;
  for (const key of keys) {
    const next = cursor[key];
    if (next == null || typeof next !== "object") return;
    cursor = next as Record<string, unknown>;
  }
  delete cursor[last];
}

export interface ComfyOutputRef {
  filename: string;
  subfolder: string;
  type: string;
}

/**
 * Extended output reference that includes whether the output carries a native
 * audio track. H3 and Seedance produce video+audio in one pass; classic Comfy
 * video workflows produce video-only results.
 */
export interface ComfyOutputWithAudio extends ComfyOutputRef {
  /** True when the output node contains an audio track (CreateVideo.audio,
   * LTXVAudioVAEDecode, or a node with an "audio" output key). */
  hasNativeAudio: boolean;
}

/**
 * Check a history output entry for an audio ref. Used to detect whether the
 * generation produced native audio alongside the video.
 */
function hasAudioOutput(nodeOut: unknown): boolean {
  if (nodeOut == null || typeof nodeOut !== "object") return false;
  const arr = (nodeOut as Record<string, unknown>).audio;
  return Array.isArray(arr) && arr.length > 0;
}

/**
 * Pull the result file ref from a /history/{promptId} response. Prefers the
 * detected output node; falls back to any node carrying media outputs.
 * Returns an extended ref that also signals whether the output has native audio.
 */
export function extractComfyOutput(
  history: unknown,
  promptId: string,
  outputNodeId?: string,
): ComfyOutputWithAudio | undefined {
  if (history == null || typeof history !== "object") return undefined;
  const entry = (history as Record<string, unknown>)[promptId];
  const outputs = (entry as Record<string, unknown> | undefined)?.outputs;
  if (outputs == null || typeof outputs !== "object") return undefined;
  const nodes = outputs as Record<string, unknown>;

  const pickFrom = (nodeOut: unknown): ComfyOutputWithAudio | undefined => {
    if (nodeOut == null || typeof nodeOut !== "object") return undefined;
    const hasNativeAudio = hasAudioOutput(nodeOut);
    for (const key of ["videos", "gifs", "images", "audio"]) {
      const arr = (nodeOut as Record<string, unknown>)[key];
      const first = Array.isArray(arr) ? arr[0] : undefined;
      if (first && typeof first === "object" && "filename" in first) {
        const ref = first as Record<string, unknown>;
        return {
          filename: String(ref.filename ?? ""),
          subfolder: String(ref.subfolder ?? ""),
          type: String(ref.type ?? "output"),
          hasNativeAudio,
        };
      }
    }
    return undefined;
  };

  if (outputNodeId && nodes[outputNodeId]) {
    const hit = pickFrom(nodes[outputNodeId]);
    if (hit) return hit;
  }
  for (const nodeOut of Object.values(nodes)) {
    const hit = pickFrom(nodeOut);
    if (hit) return hit;
  }
  return undefined;
}

/** Build the /view URL that serves a ComfyUI output file. */
export function comfyViewUrl(baseUrl: string, ref: ComfyOutputRef): string {
  const base = baseUrl.replace(/\/$/, "");
  const q = new URLSearchParams({
    filename: ref.filename,
    subfolder: ref.subfolder,
    type: ref.type,
  });
  return `${base}/view?${q.toString()}`;
}
