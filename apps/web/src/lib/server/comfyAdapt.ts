import { type MarkArtLandDb, comfyApiFiles } from "@markartland/db";
import {
  type ComfyGraph,
  type ComfyInjectValues,
  type ComfyWorkflowMapping,
  analyzeComfyWorkflow,
} from "@markartland/providers";
import type { GenerationMode } from "@markartland/shared";
import type { PreparedInvocation } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { skillSource } from "./skills";

/**
 * The "add ComfyUI workflow" skill / adapter layer. This module has two roles:
 *
 * 1. **Workflow adaptation** (existing): When a user uploads an API-format
 *    workflow, a deterministic structural pass detects the injection points,
 *    then the default LLM verifies and enriches the result. The workflow still
 *    becomes usable if the LLM is unavailable.
 *
 * 2. **Operation adapter** (E04): Bridges between the generic operation system
 *    (`PreparedInvocation` from `productionPromptCompiler` / `operationCompiler`)
 *    and the ComfyUI-specific workflow injection (`applyWorkflowInputs`).
 *    Handles native audio+video combined generation (H3 FL2VA / Ref2VA).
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

// ---------------------------------------------------------------------------
// E04 — Adapter: compiled operation → ComfyUI injection
// ---------------------------------------------------------------------------

/**
 * Detect whether an operation represents a native audio+video combined generation
 * (H3 FL2VA/Ref2VA). These produce stereo audio in the same latent pass and do
 * not need a separate TTS / audio-generation step.
 *
 * @param mapping - The ComfyWorkflowMapping from the workflow probe
 * @param mode - The generation mode from the operation
 */
export function isNativeAudioVideoOperation(
  mapping: Pick<ComfyWorkflowMapping, "h3Task" | "generatesAudio">,
  mode?: GenerationMode | string,
): boolean {
  // H3 workflows always produce native audio+video when they have a video output.
  if (mapping.h3Task) return true;
  // Seedance / other native audio+video providers are detected by mapping
  if (mapping.generatesAudio === true) return true;
  return false;
}

/**
 * Convert the generation mode to an H3 task type string for injection.
 * Returns "fl2va", "ref2va", or undefined for non-H3 workflows.
 */
export function h3TaskForMode(mode?: GenerationMode | string): "fl2va" | "ref2va" | undefined {
  if (mode === "reference" || mode === "edit" || mode === "extend") return "ref2va";
  return "fl2va";
}

/**
 * Resolve material references from a PreparedInvocation into the ComfyUI inject
 * structure. The materialRefs in PreparedInvocation are generic `Record<string, unknown>[]`,
 * so we access fields by key string.
 *
 * Returns separate lists for images (ordered, capped by mapping), audio (H3 edge
 * slots), motion videos (H3 video reference slots), and first/last frame images.
 */
export function resolveComfyMaterials(
  materialRefs: Record<string, unknown>[],
  mapping: ComfyWorkflowMapping,
): {
  firstFrame?: string;
  lastFrame?: string;
  /** identity + style images, appended in order, capped by refImageCapacity */
  images: string[];
  /** motion_video references for H3 Ref2VA */
  motionVideos: string[];
  /** audio_follow / audio_reference references for H3 Ref2VA */
  audios: string[];
  /** driving audio for classic LoadAudio workflows (not H3) */
  drivingAudios: string[];
} {
  const isH3 = mapping.h3Task !== undefined;
  let firstFrame: string | undefined;
  let lastFrame: string | undefined;
  const images: string[] = [];
  const motionVideos: string[] = [];
  const audios: string[] = [];
  const drivingAudios: string[] = [];

  for (const ref of materialRefs) {
    const contentHash = typeof ref.contentHash === "string" ? ref.contentHash : undefined;
    const materialId = typeof ref.materialId === "string" ? ref.materialId : undefined;
    const value = contentHash ?? materialId;
    const role = typeof ref.semanticRole === "string" ? ref.semanticRole : "";
    if (!value) continue;

    switch (role) {
      case "first_frame":
        firstFrame = value;
        break;
      case "last_frame":
        lastFrame = value;
        break;
      case "identity":
      case "style":
        images.push(value);
        break;
      case "motion_reference":
        motionVideos.push(value);
        break;
      case "audio_reference":
        if (isH3) {
          audios.push(value);
        } else {
          drivingAudios.push(value);
        }
        break;
      default:
        // Video references (not other roles)
        if (role === "video_reference") {
          motionVideos.push(value);
          // Check for embedded audio track reference
          const audioTrackRef =
            typeof ref.audioTrackRef === "string" ? ref.audioTrackRef : undefined;
          if (audioTrackRef) audios.push(audioTrackRef);
        }
        break;
    }
  }

  return { firstFrame, lastFrame, images, motionVideos, audios, drivingAudios };
}

/**
 * Build the `ComfyInjectValues` from a compiled operation invocation, ready for
 * `applyWorkflowInputs`. This bridges `PreparedInvocation` / `CompileInput`
 * into the Comfy injection layer.
 *
 * @param invocation - The frozen PreparedInvocation from the operation compiler
 * @param mapping - The ComfyWorkflowMapping from the workflow probe
 * @param projectDimensions - Optional pixel dimensions (width, height)
 * @returns ComfyInjectValues ready for applyWorkflowInputs
 */
export function prepareComfyInjectValues(
  invocation: Pick<PreparedInvocation, "promptPayload" | "materialRefs" | "params">,
  mapping: ComfyWorkflowMapping,
  projectDimensions?: { width: number; height: number },
): ComfyInjectValues {
  const promptPayload = invocation.promptPayload ?? {};
  const materialRefs = invocation.materialRefs ?? [];

  // Resolve materials into the Comfy injection structure
  const materials = resolveComfyMaterials(materialRefs, mapping);

  // Build linkValues for H3 edge slots
  const linkValues: Record<string, string[]> = {};
  if (mapping.linkSlots && mapping.linkSlots.length > 0) {
    // Fill frame slots
    for (const slot of mapping.linkSlots) {
      if (slot.role === "first_frame" && materials.firstFrame) {
        linkValues[slot.field] = [materials.firstFrame];
      } else if (slot.role === "last_frame" && materials.lastFrame) {
        linkValues[slot.field] = [materials.lastFrame];
      }
    }

    // Fill identity_ref image slots (appending style images after identity)
    const refImageSlots = mapping.linkSlots.filter(
      (s) => s.role === "identity_ref" && s.kind === "image",
    );
    if (refImageSlots.length > 0 && materials.images.length > 0) {
      for (let i = 0; i < Math.min(materials.images.length, refImageSlots.length); i++) {
        const slot = refImageSlots[i];
        if (slot) linkValues[slot.field] = [materials.images[i] ?? ""];
      }
    }

    // Fill motion_video slots
    const motionSlots = mapping.linkSlots.filter((s) => s.role === "motion_video");
    if (motionSlots.length > 0 && materials.motionVideos.length > 0) {
      for (let i = 0; i < Math.min(materials.motionVideos.length, motionSlots.length); i++) {
        const slot = motionSlots[i];
        if (slot) linkValues[slot.field] = [materials.motionVideos[i] ?? ""];
      }
    }

    // Fill audio_follow slots
    const audioSlots = mapping.linkSlots.filter((s) => s.kind === "audio");
    if (audioSlots.length > 0 && materials.audios.length > 0) {
      for (let i = 0; i < Math.min(materials.audios.length, audioSlots.length); i++) {
        const slot = audioSlots[i];
        if (slot) linkValues[slot.field] = [materials.audios[i] ?? ""];
      }
    }
  }

  // Extract duration from params or promptPayload
  const durationSec =
    typeof invocation.params?.durationSec === "number"
      ? invocation.params.durationSec
      : typeof promptPayload.durationSec === "number"
        ? promptPayload.durationSec
        : undefined;

  return {
    prompt: String(promptPayload.prompt ?? ""),
    negativePrompt: String(promptPayload.negative ?? ""),
    // Classic LoadImage/audio paths (non-H3)
    imageNames: materials.images,
    audioNames: materials.drivingAudios,
    // H3 edge slots
    linkValues: Object.keys(linkValues).length > 0 ? linkValues : undefined,
    // Duration converted to frames by applyWorkflowInputs
    durationSec,
    // Pixel size
    width: projectDimensions?.width,
    height: projectDimensions?.height,
    // Seed from params
    seed:
      typeof invocation.params?.seed === "number" ? (invocation.params.seed as number) : undefined,
    // H3 weight dtype from params
    h3WeightDType:
      typeof invocation.params?.h3WeightDType === "string"
        ? (invocation.params.h3WeightDType as ComfyInjectValues["h3WeightDType"])
        : undefined,
  };
}

/**
 * Full adapter: takes a PreparedInvocation and a ComfyWorkflowMapping, returns
 * the ComfyInjectValues ready for `applyWorkflowInputs`. This is the primary
 * entry point for E04's operation-to-Comfy bridge.
 */
export function adaptOperationToComfy(
  invocation: Pick<PreparedInvocation, "promptPayload" | "materialRefs" | "params">,
  mapping: ComfyWorkflowMapping,
  projectDimensions?: { width: number; height: number },
): ComfyInjectValues {
  return prepareComfyInjectValues(invocation, mapping, projectDimensions);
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

  const fam = parsed.styleFamily;
  const styleFamily = fam === "2d" || fam === "3d" || fam === "realpeople" ? fam : null;
  return {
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
