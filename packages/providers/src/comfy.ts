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
  promptPath?: string;
  negativePath?: string;
  /** INTConstant titled "秒数"/seconds */
  durationPath?: string;
  /** every randomisable seed input (KSampler.seed / SamplerCustom.noise_seed) */
  seedPaths: string[];
  /** the Save/Create node whose outputs hold the result file */
  outputNodeId?: string;
  /** present when the graph degrades to 0..N images via a ReferenceLatent ladder */
  referenceChain?: ComfyReferenceChain;
}

const NEGATIVE_RE = /neg|负/i;
const SECONDS_RE = /秒|second|duration/i;
const OUTPUT_PRIORITY = ["SaveVideo", "CreateVideo", "VHS_VideoCombine", "SaveImage", "SaveAudio"];

function title(node: ComfyNode): string {
  return node._meta?.title ?? "";
}

/** Detect injection points from a ComfyUI API-format graph. Deterministic. */
export function analyzeComfyWorkflow(graph: ComfyGraph): ComfyWorkflowMapping {
  const ids = Object.keys(graph)
    .filter((id) => graph[id]?.class_type)
    .sort((a, b) => Number(a) - Number(b));

  const imagePaths: string[] = [];
  const clipPositive: string[] = [];
  const clipNegative: string[] = [];
  const seedPaths: string[] = [];
  let durationPath: string | undefined;
  let outputNodeId: string | undefined;
  let outputRank = OUTPUT_PRIORITY.length;
  let sawVideoOutput = false;

  for (const id of ids) {
    const node = graph[id];
    if (!node) continue;
    const cls = node.class_type;

    if (cls === "LoadImage") imagePaths.push(`${id}.inputs.image`);
    else if (cls === "CLIPTextEncode") {
      (NEGATIVE_RE.test(title(node)) ? clipNegative : clipPositive).push(`${id}.inputs.text`);
    } else if (cls === "INTConstant" && !durationPath && SECONDS_RE.test(title(node))) {
      durationPath = `${id}.inputs.value`;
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

  return {
    kind: sawVideoOutput ? "video" : "image",
    imagePaths,
    promptPath: clipPositive[0],
    negativePath: clipNegative[0],
    durationPath,
    seedPaths,
    outputNodeId,
    referenceChain: detectReferenceChain(graph, imagePaths.length),
  };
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
  return InputContractSchema.parse({
    kind: mapping.kind,
    // Expose a negative slot only when the workflow actually has a negative CLIP
    // node, so the projector forwards the suppression prompt to runComfyJob.
    scalarFields: mapping.negativePath ? { negative: "negative" } : {},
    slots:
      capacity > 0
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
        : [],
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
  durationSec?: number;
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
  if (values.negativePrompt && mapping.negativePath) {
    setByPath(clone, mapping.negativePath, values.negativePrompt);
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

  if (values.durationSec !== undefined && mapping.durationPath) {
    setByPath(clone, mapping.durationPath, values.durationSec);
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
