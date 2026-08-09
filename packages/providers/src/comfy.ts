import { type InputContract, InputContractSchema } from "@markartland/shared";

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
}

export interface ComfyImageSlot {
  path: string;
  field: string;
  role: "first_frame" | "last_frame" | "identity_ref";
  required: boolean;
}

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
export function framesForDuration(seconds: number, fps: number, step = 4): number {
  const safeStep = Number.isInteger(step) && step > 0 ? step : 4;
  const raw = Math.round(Math.max(0, seconds) * (fps > 0 ? fps : DEFAULT_FPS));
  const snapped = Math.round((raw - 1) / safeStep) * safeStep + 1;
  return Math.max(1, snapped);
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
    if (rank !== -1 && rank < outputRank) {
      outputRank = rank;
      outputNodeId = id;
    }
    if (cls === "SaveVideo" || cls === "CreateVideo" || cls === "VHS_VideoCombine") {
      sawVideoOutput = true;
    }
  }

  // Prefer an explicit seconds node regardless of numeric node ordering. Only
  // use the LTX whitelist path after the complete graph has been inspected.
  if (!durationPath) durationPath = ltxDurationFallbackPath;

  const imageSlots = detectFrameImageSlots(graph, imagePaths);
  return {
    kind: sawVideoOutput ? "video" : "image",
    imagePaths,
    ...(imageSlots ? { imageSlots } : {}),
    audioPaths,
    promptPath: clipPositive[0],
    negativePromptPath: clipNegative[0],
    durationPath,
    frameLengthPath,
    ...(fps !== undefined ? { fps } : {}),
    dimensionPaths,
    seedPaths,
    outputNodeId,
    referenceChain: detectReferenceChain(graph, imagePaths.length),
  };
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
  return InputContractSchema.parse({
    kind: mapping.kind,
    // Expose a negative slot only when the workflow actually has a negative CLIP
    // node, so the projector forwards the suppression prompt to runComfyJob.
    scalarFields: mapping.negativePromptPath ? { negative: "negative" } : {},
    slots: [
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
      // fixed on/off.
      ...(audioCapacity > 0
        ? [
            {
              role: "audio_follow",
              required: false,
              min: 0,
              max: audioCapacity,
              field: "audio",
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

export interface ComfyInjectValues {
  prompt?: string;
  /** suppression prompt for the workflow's negative CLIP node, when present */
  negativePrompt?: string;
  /** uploaded ComfyUI filenames, in reference order */
  imageNames?: string[];
  /** uploaded driving-audio filenames for audio-driven (lipsync) workflows */
  audioNames?: string[];
  /** clip length in seconds; goes to the 秒数 node and (as frames) the length node */
  durationSec?: number;
  /** output pixel size, computed from the project ratio + resolution */
  width?: number;
  height?: number;
  seed?: number;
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
  if (values.prompt && mapping.promptPath) setByPath(clone, mapping.promptPath, values.prompt);
  if (values.negativePrompt && mapping.negativePromptPath) {
    setByPath(clone, mapping.negativePromptPath, values.negativePrompt);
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
    for (let i = 0; i < names.length; i += 1) {
      const path = mapping.imagePaths[i];
      const name = names[i];
      if (path && name) setByPath(clone, path, name);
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
  // the project-derived dimensions on every Empty/Latent node.
  if (values.width !== undefined && values.height !== undefined) {
    for (const dim of mapping.dimensionPaths) {
      setByPath(clone, dim.width, values.width);
      setByPath(clone, dim.height, values.height);
    }
  }

  // Duration → seconds node verbatim; AND (separately) → a frame-length node as
  // a 4n+1 frame count using the workflow's own fps. A graph may expose either,
  // both, or neither.
  if (values.durationSec !== undefined) {
    if (mapping.durationPath) setByPath(clone, mapping.durationPath, values.durationSec);
    if (mapping.frameLengthPath) {
      setByPath(
        clone,
        mapping.frameLengthPath,
        framesForDuration(values.durationSec, mapping.fps ?? DEFAULT_FPS),
      );
    }
  }
  if (values.seed !== undefined) {
    for (const path of mapping.seedPaths) setByPath(clone, path, values.seed);
  }
  // Pruning last keeps the sampler (and its seed) but removes the now-orphaned
  // reference groups — the same minimal graph the reference vendor builds.
  if (chain) pruneUnreachable(clone, mapping.outputNodeId);
  return clone;
}

export interface ComfyOutputRef {
  filename: string;
  subfolder: string;
  type: string;
}

/**
 * Pull the result file ref from a /history/{promptId} response. Prefers the
 * detected output node; falls back to any node carrying media outputs.
 */
export function extractComfyOutput(
  history: unknown,
  promptId: string,
  outputNodeId?: string,
): ComfyOutputRef | undefined {
  if (history == null || typeof history !== "object") return undefined;
  const entry = (history as Record<string, unknown>)[promptId];
  const outputs = (entry as Record<string, unknown> | undefined)?.outputs;
  if (outputs == null || typeof outputs !== "object") return undefined;
  const nodes = outputs as Record<string, unknown>;

  const pickFrom = (nodeOut: unknown): ComfyOutputRef | undefined => {
    if (nodeOut == null || typeof nodeOut !== "object") return undefined;
    for (const key of ["videos", "gifs", "images", "audio"]) {
      const arr = (nodeOut as Record<string, unknown>)[key];
      const first = Array.isArray(arr) ? arr[0] : undefined;
      if (first && typeof first === "object" && "filename" in first) {
        const ref = first as Record<string, unknown>;
        return {
          filename: String(ref.filename ?? ""),
          subfolder: String(ref.subfolder ?? ""),
          type: String(ref.type ?? "output"),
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
