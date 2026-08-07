import { type MarkArtLandDb, comfyApiFiles } from "@markartland/db";
import {
  type ComfyGraph,
  type ComfyWorkflowMapping,
  analyzeComfyWorkflow,
} from "@markartland/providers";
import { eq } from "drizzle-orm";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { skillSource } from "./skills";

/**
 * The "add ComfyUI workflow" skill. When a user uploads an API-format workflow,
 * this runs in the background: a deterministic structural pass detects the
 * injection points, then the default LLM (guided by the comfy-workflow-adaptation
 * skill) verifies and enriches the result — classifying kind, capacity, audio,
 * and art-style family. Deterministic structure is the source of truth; the LLM
 * is advisory enrichment, so the workflow still becomes usable if the LLM is
 * unavailable. Writes the file's status (adapting → ready | failed) for the UI.
 */

export interface ComfyAdaptMeta {
  kind: "image" | "video";
  maxReferenceImages: number;
  hasPrompt: boolean;
  hasOutput: boolean;
  durationControllable: boolean;
  supportsAudio: boolean;
  styleFamily: "2d" | "3d" | "realpeople" | null;
  summary: string;
  /** deterministic injection points are persisted with the adaptation result */
  mapping: ComfyWorkflowMapping;
  /** whether the LLM enrichment succeeded, or we fell back to heuristics */
  source: "heuristic" | "llm";
}

function hasNativeAudio(graph: ComfyGraph): boolean {
  return Object.values(graph).some((node) =>
    ["LTXVEmptyLatentAudio", "LTXVAudioVAEDecode"].includes(node.class_type),
  );
}

function heuristicMeta(mapping: ComfyWorkflowMapping, graph: ComfyGraph): ComfyAdaptMeta {
  return {
    kind: mapping.kind,
    maxReferenceImages: mapping.imagePaths.length,
    hasPrompt: Boolean(mapping.promptPath),
    hasOutput: Boolean(mapping.outputNodeId),
    durationControllable: Boolean(mapping.durationPath),
    supportsAudio: mapping.audioPaths.length > 0 || hasNativeAudio(graph),
    styleFamily: null,
    summary: `${mapping.kind === "video" ? "Video" : "Image"} workflow with ${mapping.imagePaths.length} reference input(s)`,
    mapping,
    source: "heuristic",
  };
}

/** Analyze an uploaded API graph without touching the database or the file. */
export function buildComfyAdaptMeta(graph: ComfyGraph): ComfyAdaptMeta {
  return heuristicMeta(analyzeComfyWorkflow(graph), graph);
}

/** Pull the first JSON object out of an LLM reply (tolerates ``` fences / prose). */
function parseJsonObject(text: string): Record<string, unknown> | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function enrichWithLlm(
  db: MarkArtLandDb,
  workflowJson: string,
  mapping: ComfyWorkflowMapping,
): Promise<Partial<ComfyAdaptMeta> | null> {
  const skill = skillSource().find("comfy-workflow-adaptation");
  const model = defaultTextModelName(db, "");
  if (!skill || !model) return null;

  const llm = buildRecordingLlmClient(db, "", "comfy:adaptation");
  const user = `Deterministic analysis:\n${JSON.stringify(mapping)}\n\nWorkflow JSON:\n${workflowJson.slice(0, 24_000)}`;
  const response = await llm.call({
    system: skill.instructions,
    messages: [{ role: "user", content: user }],
    tools: [],
    model,
  });

  const parsed = parseJsonObject(response.text);
  if (!parsed) return null;

  const kind = parsed.kind === "video" ? "video" : parsed.kind === "image" ? "image" : undefined;
  const fam = parsed.styleFamily;
  const styleFamily = fam === "2d" || fam === "3d" || fam === "realpeople" ? fam : null;
  return {
    ...(kind ? { kind } : {}),
    maxReferenceImages:
      typeof parsed.maxReferenceImages === "number"
        ? parsed.maxReferenceImages
        : mapping.imagePaths.length,
    supportsAudio: Boolean(parsed.supportsAudio),
    styleFamily,
    summary: typeof parsed.summary === "string" ? parsed.summary : undefined,
    source: "llm",
  };
}

/** Run the adaptation for one uploaded workflow file (fire-and-forget safe). */
export async function adaptComfyWorkflow(db: MarkArtLandDb, fileId: string): Promise<void> {
  const file = db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, fileId)).get();
  if (!file) return;

  try {
    const graph = JSON.parse(file.json) as ComfyGraph;
    const mapping = analyzeComfyWorkflow(graph);
    let meta = buildComfyAdaptMeta(graph);

    try {
      const enrichment = await enrichWithLlm(db, file.json, mapping);
      if (enrichment) meta = { ...meta, ...enrichment };
    } catch {
      // LLM unavailable or errored — keep the heuristic result
    }

    const usable = meta.hasOutput && (meta.hasPrompt || meta.maxReferenceImages > 0);
    if (!usable) {
      db.update(comfyApiFiles)
        .set({
          status: "failed",
          errorReason: "No prompt input or output node found — is this an API-format workflow?",
          meta: JSON.stringify(meta),
        })
        .where(eq(comfyApiFiles.id, fileId))
        .run();
      return;
    }

    db.update(comfyApiFiles)
      .set({ status: "ready", errorReason: null, kind: meta.kind, meta: JSON.stringify(meta) })
      .where(eq(comfyApiFiles.id, fileId))
      .run();
  } catch (err) {
    db.update(comfyApiFiles)
      .set({
        status: "failed",
        errorReason: err instanceof Error ? err.message : "adaptation failed",
      })
      .where(eq(comfyApiFiles.id, fileId))
      .run();
  }
}
