import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { LlmCallInput, LlmResponse } from "@markartland/agent";
import {
  type AssetFeatureCard,
  type AssetVisualSpec,
  AssetVisualSpecSchema,
} from "@markartland/shared";
import { z } from "zod";
import { type FfmpegCommandRunner, runFfmpeg } from "./ffmpeg";
import { parseJsonObjectWithSchema } from "./novelGeneration";

export const CONTINUITY_QUALITY_EVIDENCE_VERSION = "continuity-quality-v1";
export const CONTINUITY_VISION_PROMPT_VERSION = "continuity-vision-v1";

export type ContinuityQualityStatus = "pass" | "warn" | "fail" | "unavailable";
export type ContinuityFacetStatus = "match" | "mismatch" | "unavailable";

export interface ContinuityQualitySubject {
  subjectId: string;
  kind: "character" | "scene" | "prop";
  referenceHash: string;
  visualSpec: AssetVisualSpec;
  /** Existing reference-image evidence from the shared feature-card channel. */
  featureCard?: AssetFeatureCard;
  expectedState?: Readonly<Record<string, string>>;
  allowedStateChanges?: readonly string[];
}

export interface ContinuityFrameObservation {
  subjectId: string;
  visible: boolean;
  facets: Partial<Record<string, ContinuityFacetStatus>>;
  state: Record<string, string>;
  confidence: "low" | "medium" | "high";
}

export interface ContinuityVisionFrameInput {
  imagePath: string;
  timestampMs: number | null;
  subjects: readonly ContinuityQualitySubject[];
}

export type ContinuityVisionAnalyzer = (
  input: ContinuityVisionFrameInput,
) => Promise<readonly ContinuityFrameObservation[]>;

export interface ContinuityQualityCheck {
  checkId: string;
  subjectId: string;
  subjectKind: ContinuityQualitySubject["kind"];
  facet: string;
  status: Exclude<ContinuityQualityStatus, "unavailable">;
  frameTimestampMs: number | null;
  detailCode: string;
}

export interface ContinuityQualityEvaluation {
  status: ContinuityQualityStatus;
  candidateId: string;
  candidateHash: string;
  evidenceVersion: typeof CONTINUITY_QUALITY_EVIDENCE_VERSION;
  visionModelId: string | null;
  visionPromptVersion: typeof CONTINUITY_VISION_PROMPT_VERSION;
  frameTimestampsMs: number[];
  checks: ContinuityQualityCheck[];
  calls: { ffmpeg: number; vision: number };
  reasonCode?:
    | "vision_model_unavailable"
    | "frame_extraction_unavailable"
    | "required_subjects_missing";
}

export interface EvaluateContinuityQualityInput {
  candidateId: string;
  candidateHash: string;
  mediaKind: "image" | "video";
  mediaPath: string;
  durationSec?: number;
  subjects: readonly ContinuityQualitySubject[];
  visionModelId?: string;
}

export interface ContinuityQualityEvaluatorDependencies {
  analyzeFrame?: ContinuityVisionAnalyzer;
  runCommand?: FfmpegCommandRunner;
  extractVideoFrames?: (input: {
    sourcePath: string;
    durationSec: number;
  }) => Promise<Array<{ imagePath: string; timestampMs: number }>>;
}

const FACETS_BY_KIND = {
  character: ["immutableTraits", "signatureMarks"],
  scene: ["topology", "anchors", "palette"],
  prop: ["geometry", "scale", "ownership"],
} as const;

const FACET_OBSERVATION_SCHEMA = z.enum(["match", "mismatch", "unavailable"]);
const VISION_OBSERVATION_SCHEMA = z
  .object({
    observations: z
      .array(
        z
          .object({
            subjectId: z.string().trim().min(1).max(200),
            visible: z.boolean(),
            facets: z.record(FACET_OBSERVATION_SCHEMA).default({}),
            state: z.record(z.string().trim().max(200)).default({}),
            confidence: z.enum(["low", "medium", "high"]),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

const CONTINUITY_VISION_SYSTEM = `Evaluate only continuity facts for the named required subjects in this image.
Return one JSON object with observations[]. For every subject return subjectId, visible, facets, state, confidence.
Facet values are match, mismatch, or unavailable. Do not score beauty, composition, style quality, or creativity.
Compare character immutableTraits/signatureMarks; scene topology/anchors/palette; prop geometry/scale/ownership.
Use unavailable when a fact is occluded or cannot be established. Never infer a pass from missing evidence.`;

function expectedFacetPayload(subject: ContinuityQualitySubject): Record<string, unknown> {
  const spec = AssetVisualSpecSchema.parse(subject.visualSpec);
  if (subject.kind === "character" && spec.kind === "character") {
    return {
      immutableTraits: spec.immutableTraits,
      signatureMarks: spec.signatureMarks,
    };
  }
  if (subject.kind === "scene" && spec.kind === "scene") {
    return {
      topology: spec.topology ?? null,
      anchors: spec.anchors,
      palette: subject.featureCard?.palette ?? [],
    };
  }
  if (subject.kind === "prop" && spec.kind === "prop") {
    return {
      geometry: spec.geometry ?? null,
      scale: spec.scale ?? null,
      ownership: spec.ownerCharacterIds,
    };
  }
  throw new Error("continuity_subject_kind_mismatch");
}

function imageMime(path: string): string {
  const extension = extname(path.split("?", 1)[0] ?? path).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  return "image/png";
}

function imageUrl(path: string): string {
  if (/^(https?:|data:)/i.test(path)) return path;
  return `data:${imageMime(path)};base64,${readFileSync(path).toString("base64")}`;
}

/** Adapter for the same image+structured-LLM channel used by feature cards. */
export function createContinuityVisionAnalyzer(input: {
  model: string;
  call: (request: LlmCallInput) => Promise<LlmResponse>;
  abortSignal?: AbortSignal;
}): ContinuityVisionAnalyzer {
  return async (frame) => {
    const expected = frame.subjects.map((subject) => ({
      subjectId: subject.subjectId,
      kind: subject.kind,
      expected: expectedFacetPayload(subject),
      expectedState: subject.expectedState ?? {},
    }));
    const response = await input.call({
      system: CONTINUITY_VISION_SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: JSON.stringify({ promptVersion: CONTINUITY_VISION_PROMPT_VERSION, expected }),
            },
            { type: "image_url", image_url: { url: imageUrl(frame.imagePath) } },
          ],
        },
      ],
      tools: [],
      model: input.model,
      purpose: "structured_generation",
      abortSignal: input.abortSignal,
    });
    const parsed = parseJsonObjectWithSchema(
      response.text,
      VISION_OBSERVATION_SCHEMA,
      "continuity quality observation",
    );
    return parsed.observations.map((observation) => ({
      ...observation,
      facets: observation.facets ?? {},
      state: observation.state ?? {},
    }));
  };
}

function expectedFacets(subject: ContinuityQualitySubject): string[] {
  const payload = expectedFacetPayload(subject);
  return FACETS_BY_KIND[subject.kind].filter((facet) => {
    const value = payload[facet];
    return value !== null && value !== undefined && (!Array.isArray(value) || value.length > 0);
  });
}

function rank(status: Exclude<ContinuityQualityStatus, "unavailable">): number {
  return status === "fail" ? 2 : status === "warn" ? 1 : 0;
}

function aggregate(checks: readonly ContinuityQualityCheck[]): ContinuityQualityStatus {
  if (checks.length === 0) return "warn";
  if (checks.some((check) => check.status === "fail")) return "fail";
  if (checks.some((check) => check.status === "warn")) return "warn";
  return "pass";
}

async function extractThreeFrames(input: {
  sourcePath: string;
  durationSec: number;
  runCommand?: FfmpegCommandRunner;
}): Promise<{
  frames: Array<{ imagePath: string; timestampMs: number }>;
  cleanup: () => void;
  calls: number;
}> {
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0) {
    throw new Error("continuity_video_duration_invalid");
  }
  const directory = mkdtempSync(join(tmpdir(), "continuity-quality-"));
  const timestampsMs = [
    0,
    Math.round(input.durationSec * 500),
    Math.max(0, Math.round(input.durationSec * 1000) - 50),
  ];
  const frames = timestampsMs.map((timestampMs, index) => ({
    imagePath: join(directory, `frame-${index}.png`),
    timestampMs,
  }));
  let calls = 0;
  try {
    for (const frame of frames) {
      calls += 1;
      await runFfmpeg(
        [
          "-y",
          "-ss",
          (frame.timestampMs / 1000).toFixed(3),
          "-i",
          input.sourcePath,
          "-frames:v",
          "1",
          frame.imagePath,
        ],
        { runCommand: input.runCommand },
      );
    }
    return { frames, calls, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { calls });
  }
}

function checkId(subjectId: string, facet: string, timestampMs: number | null): string {
  return `${subjectId}:${facet}:${timestampMs ?? "image"}`;
}

function evaluateObservations(
  subjects: readonly ContinuityQualitySubject[],
  frames: readonly {
    timestampMs: number | null;
    observations: readonly ContinuityFrameObservation[];
  }[],
): ContinuityQualityCheck[] {
  const checks: ContinuityQualityCheck[] = [];
  for (const subject of subjects) {
    const allowedChanges = new Set(subject.allowedStateChanges ?? []);
    const visibleStates = new Map<string, Set<string>>();
    let visibleFrames = 0;
    for (const frame of frames) {
      const observation = frame.observations.find((item) => item.subjectId === subject.subjectId);
      if (!observation?.visible) {
        checks.push({
          checkId: checkId(subject.subjectId, "visibility", frame.timestampMs),
          subjectId: subject.subjectId,
          subjectKind: subject.kind,
          facet: "visibility",
          status: "warn",
          frameTimestampMs: frame.timestampMs,
          detailCode: observation ? "subject_not_visible" : "subject_observation_missing",
        });
        continue;
      }
      visibleFrames += 1;
      for (const facet of expectedFacets(subject)) {
        const verdict = observation.facets[facet] ?? "unavailable";
        checks.push({
          checkId: checkId(subject.subjectId, facet, frame.timestampMs),
          subjectId: subject.subjectId,
          subjectKind: subject.kind,
          facet,
          status: verdict === "mismatch" ? "fail" : verdict === "match" ? "pass" : "warn",
          frameTimestampMs: frame.timestampMs,
          detailCode:
            verdict === "mismatch"
              ? "visual_fact_mismatch"
              : verdict === "match"
                ? "visual_fact_match"
                : "visual_fact_unavailable",
        });
      }
      for (const [field, value] of Object.entries(observation.state)) {
        const values = visibleStates.get(field) ?? new Set<string>();
        values.add(value);
        visibleStates.set(field, values);
        const expected = subject.expectedState?.[field];
        if (expected !== undefined && expected !== value) {
          checks.push({
            checkId: checkId(subject.subjectId, `state:${field}`, frame.timestampMs),
            subjectId: subject.subjectId,
            subjectKind: subject.kind,
            facet: `state:${field}`,
            status: "fail",
            frameTimestampMs: frame.timestampMs,
            detailCode: "continuity_state_mismatch",
          });
        }
      }
    }
    if (visibleFrames === 0) continue;
    for (const [field, values] of visibleStates) {
      if (values.size <= 1 || allowedChanges.has(field)) continue;
      checks.push({
        checkId: checkId(subject.subjectId, `cross_frame:${field}`, null),
        subjectId: subject.subjectId,
        subjectKind: subject.kind,
        facet: `cross_frame:${field}`,
        status: "fail",
        frameTimestampMs: null,
        detailCode: "unapproved_cross_frame_state_change",
      });
    }
  }
  return checks.sort(
    (left, right) =>
      left.subjectId.localeCompare(right.subjectId) ||
      (left.frameTimestampMs ?? -1) - (right.frameTimestampMs ?? -1) ||
      left.facet.localeCompare(right.facet),
  );
}

/** Evaluate identity/scene/prop continuity only; this is not an aesthetic scorer. */
export async function evaluateContinuityQuality(
  input: EvaluateContinuityQualityInput,
  dependencies: ContinuityQualityEvaluatorDependencies = {},
): Promise<ContinuityQualityEvaluation> {
  const base = {
    candidateId: input.candidateId,
    candidateHash: input.candidateHash,
    evidenceVersion: CONTINUITY_QUALITY_EVIDENCE_VERSION,
    visionModelId: input.visionModelId ?? null,
    visionPromptVersion: CONTINUITY_VISION_PROMPT_VERSION,
  } as const;
  if (input.subjects.length === 0) {
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: [],
      checks: [],
      calls: { ffmpeg: 0, vision: 0 },
      reasonCode: "required_subjects_missing",
    };
  }
  if (!dependencies.analyzeFrame) {
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: [],
      checks: [],
      calls: { ffmpeg: 0, vision: 0 },
      reasonCode: "vision_model_unavailable",
    };
  }

  let cleanup = () => {};
  let ffmpegCalls = 0;
  let frames: Array<{ imagePath: string; timestampMs: number | null }>;
  try {
    if (input.mediaKind === "image") {
      frames = [{ imagePath: input.mediaPath, timestampMs: null }];
    } else if (dependencies.extractVideoFrames) {
      const extracted = await dependencies.extractVideoFrames({
        sourcePath: input.mediaPath,
        durationSec: input.durationSec ?? 0,
      });
      ffmpegCalls = Math.min(extracted.length, 3);
      if (extracted.length !== 3) throw new Error("continuity_video_requires_three_frames");
      frames = extracted.map((frame) => ({ ...frame }));
    } else {
      const extracted = await extractThreeFrames({
        sourcePath: input.mediaPath,
        durationSec: input.durationSec ?? 0,
        runCommand: dependencies.runCommand,
      });
      frames = extracted.frames;
      ffmpegCalls = extracted.calls;
      cleanup = extracted.cleanup;
    }
  } catch (error) {
    const calls =
      error && typeof error === "object" && "calls" in error && typeof error.calls === "number"
        ? error.calls
        : ffmpegCalls;
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: [],
      checks: [],
      calls: { ffmpeg: Math.min(calls, 3), vision: 0 },
      reasonCode: "frame_extraction_unavailable",
    };
  }

  let visionCalls = 0;
  try {
    const observed: Array<{
      timestampMs: number | null;
      observations: readonly ContinuityFrameObservation[];
    }> = [];
    for (const frame of frames) {
      visionCalls += 1;
      const observations = await dependencies.analyzeFrame({
        imagePath: frame.imagePath,
        timestampMs: frame.timestampMs,
        subjects: input.subjects,
      });
      observed.push({ timestampMs: frame.timestampMs, observations });
    }
    const checks = evaluateObservations(input.subjects, observed);
    return {
      ...base,
      status: aggregate(checks),
      frameTimestampsMs: frames.flatMap((frame) =>
        frame.timestampMs === null ? [] : [frame.timestampMs],
      ),
      checks,
      calls: { ffmpeg: ffmpegCalls, vision: visionCalls },
    };
  } catch {
    return {
      ...base,
      status: "unavailable",
      frameTimestampsMs: frames.flatMap((frame) =>
        frame.timestampMs === null ? [] : [frame.timestampMs],
      ),
      checks: [],
      calls: { ffmpeg: ffmpegCalls, vision: visionCalls },
      reasonCode: "vision_model_unavailable",
    };
  } finally {
    cleanup();
  }
}
