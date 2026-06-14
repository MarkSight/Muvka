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
  };
}

/** A ComfyUI workflow's input contract: capacity is the number of LoadImage nodes. */
export function inputContractFromComfy(mapping: ComfyWorkflowMapping): InputContract {
  return InputContractSchema.parse({
    kind: mapping.kind,
    slots:
      mapping.imagePaths.length > 0
        ? [
            {
              role: "identity_ref",
              min: 0,
              max: mapping.imagePaths.length,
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
  for (let i = 0; i < (values.imageNames?.length ?? 0); i += 1) {
    const path = mapping.imagePaths[i];
    const name = values.imageNames?.[i];
    if (path && name) setByPath(clone, path, name);
  }
  if (values.durationSec !== undefined && mapping.durationPath) {
    setByPath(clone, mapping.durationPath, values.durationSec);
  }
  if (values.seed !== undefined) {
    for (const path of mapping.seedPaths) setByPath(clone, path, values.seed);
  }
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
