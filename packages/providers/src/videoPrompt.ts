import type { VideoDesc, VideoPromptFormat } from "@markartland/shared";

/**
 * Video prompt builders: translate a structured VideoDesc into the prompt
 * format a model family expects. These are PURE REFORMATTERS — they only use
 * fields present in the VideoDesc and the supplied asset names. They never
 * invent assets, dialogue, shots, or plot.
 */

export interface VideoPromptInput {
  desc: VideoDesc;
  /** resolved names of desc.assetIds, in the same order */
  assetNames: string[];
  durationSec: number;
  /** project/director style fragment to prepend (visual style only) */
  styleFragment?: string;
  /** optional style/provider suppression text merged with dialect defaults */
  negative?: string;
  /** only render synchronized audio cues when the selected workflow declares it */
  supportsAudio?: boolean;
  /** present when the format consumes keyframes */
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  referenceImagePaths?: string[];
}

export interface BuiltVideoPrompt {
  format: VideoPromptFormat;
  prompt: string;
  /** transported separately from the positive prompt when the workflow supports it */
  negativePrompt?: string;
  /** image inputs in the order the model expects */
  images: string[];
  durationSec: number;
}

export type VideoPromptRenderResult = Omit<BuiltVideoPrompt, "format">;
export type VideoPromptRenderer = (input: VideoPromptInput) => VideoPromptRenderResult;

const videoPromptRenderers: Partial<Record<VideoPromptFormat, VideoPromptRenderer>> = {};

/** Register one model-family dialect without changing the central dispatcher. */
export function registerVideoPromptRenderer(
  format: VideoPromptFormat,
  renderer: VideoPromptRenderer,
): () => void {
  const previous = videoPromptRenderers[format];
  videoPromptRenderers[format] = renderer;
  return () => {
    if (previous) videoPromptRenderers[format] = previous;
    else delete videoPromptRenderers[format];
  };
}

const SHOT_SIZE_TEXT = {
  extreme_wide: "extreme wide shot",
  wide: "wide shot",
  full: "full shot",
  medium: "medium shot",
  medium_close: "medium close-up",
  close_up: "close-up",
  extreme_close_up: "extreme close-up",
} satisfies Record<VideoDesc["shotSize"], string>;

const CAMERA_TEXT: Record<string, string> = {
  static: "static camera",
  pan_left: "camera pans left",
  pan_right: "camera pans right",
  tilt_up: "camera tilts up",
  tilt_down: "camera tilts down",
  push_in: "camera pushes in",
  pull_out: "camera pulls out",
  tracking: "tracking shot",
  handheld: "handheld camera",
  crane: "crane shot",
  orbit: "camera orbits the subject",
  zoom_in: "camera zooms in",
  zoom_out: "camera zooms out",
};

const NO_ONSCREEN_TEXT = "no subtitles, no captions, no watermark, no title overlay, no UI text";

function dialogueActionLines(desc: VideoDesc): string[] {
  const lines = desc.dialogue
    .map((d) => {
      if (d.kind === "narration") return "narration voiceover is present";
      if (d.kind === "inner_voice") {
        const speaker = d.speaker?.trim();
        return speaker ? `${speaker} has inner voiceover` : "inner voiceover is present";
      }
      const speaker = d.speaker?.trim();
      return speaker ? `${speaker} speaks` : "a character speaks";
    })
    .filter((line) => line.length > 0);
  return [...new Set(lines)];
}

function corePromptParts(input: VideoPromptInput, includeAppearance: boolean): string[] {
  const { desc } = input;
  const parts: string[] = [];
  if (input.styleFragment) parts.push(input.styleFragment);
  if (includeAppearance) {
    if (desc.scene) parts.push(`Scene: ${desc.scene}`);
    if (desc.visual) parts.push(desc.visual);
    if (input.assetNames.length > 0) parts.push(`Featuring: ${input.assetNames.join(", ")}`);
  }
  const shot = SHOT_SIZE_TEXT[desc.shotSize];
  if (shot) parts.push(shot);
  const camera = CAMERA_TEXT[desc.cameraMovement];
  if (camera) parts.push(camera);
  if (desc.characterAction) parts.push(`Action: ${desc.characterAction}`);
  if (desc.emotion) parts.push(`Emotion: ${desc.emotion}`);
  if (includeAppearance && desc.lighting) parts.push(`Lighting: ${desc.lighting}`);
  const lines = dialogueActionLines(desc);
  if (lines.length > 0) parts.push(`Dialogue action: ${lines.join(", ")}`);
  if (desc.soundEffects.length > 0) parts.push(`SFX: ${desc.soundEffects.join(", ")}`);
  parts.push(NO_ONSCREEN_TEXT);
  return parts;
}

function renderMultiReference(input: VideoPromptInput): VideoPromptRenderResult {
  // References carry identity; the prompt names each reference's role.
  const refs = input.referenceImagePaths ?? [];
  const roleLines = input.assetNames.map((name, i) => `[Image ${i + 1}] is ${name}.`);
  const prompt = [...roleLines, ...corePromptParts(input, true)].join(" ");
  return { prompt, images: refs, durationSec: input.durationSec };
}

function renderFirstFrame(input: VideoPromptInput): VideoPromptRenderResult {
  // The keyframe carries all appearance; describe only motion and sound.
  if (!input.firstFramePath) throw new Error("first_frame format requires a first frame image");
  const prompt = corePromptParts(input, false).join(" ");
  return { prompt, images: [input.firstFramePath], durationSec: input.durationSec };
}

function renderFirstLastFrame(input: VideoPromptInput): VideoPromptRenderResult {
  if (!input.firstFramePath || !input.lastFramePath) {
    throw new Error("first_last_frame format requires both keyframes");
  }
  const prompt = [
    "Transition from the first frame to the last frame.",
    ...corePromptParts(input, false),
    "No new elements may appear mid-shot.",
  ].join(" ");
  return {
    prompt,
    images: [input.firstFramePath, input.lastFramePath],
    durationSec: input.durationSec,
  };
}

function renderSeedance2(input: VideoPromptInput): VideoPromptRenderResult {
  // Structured segments separated by " -- ", references first.
  const refs = input.referenceImagePaths ?? [];
  const segments = [
    input.assetNames.length > 0 ? `subjects: ${input.assetNames.join(", ")}` : "",
    input.desc.scene ? `scene: ${input.desc.scene}` : "",
    input.desc.visual,
    SHOT_SIZE_TEXT[input.desc.shotSize] ?? "",
    CAMERA_TEXT[input.desc.cameraMovement] ?? "",
    input.desc.characterAction ? `action: ${input.desc.characterAction}` : "",
    input.desc.emotion ? `mood: ${input.desc.emotion}` : "",
    input.desc.lighting ? `lighting: ${input.desc.lighting}` : "",
    ...dialogueActionLines(input.desc).map((line) => `dialogue action: ${line}`),
    input.desc.soundEffects.length > 0 ? `sfx: ${input.desc.soundEffects.join(", ")}` : "",
    NO_ONSCREEN_TEXT,
  ].filter((s) => s.length > 0);
  const style = input.styleFragment ? `${input.styleFragment} -- ` : "";
  return {
    prompt: style + segments.join(" -- "),
    images: refs,
    durationSec: input.durationSec,
  };
}

function renderWanSingleImage(input: VideoPromptInput): VideoPromptRenderResult {
  // Single image-to-video: one first-frame image, concise motion prompt.
  if (!input.firstFramePath) throw new Error("wan_2_6_single_image requires a first frame image");
  const motion = [
    CAMERA_TEXT[input.desc.cameraMovement] ?? "static camera",
    input.desc.characterAction,
    input.desc.emotion ? `${input.desc.emotion} mood` : "",
    ...dialogueActionLines(input.desc).map((line) => `dialogue action: ${line}`),
    NO_ONSCREEN_TEXT,
  ]
    .filter((s) => s && s.length > 0)
    .join(", ");
  return {
    prompt: motion,
    images: [input.firstFramePath],
    durationSec: input.durationSec,
  };
}

export const LTX_PROMPT_CONFIG = {
  identityLockMinWords: 24,
  identityLockMaxWords: 32,
  sceneMaxWords: 18,
  actionMaxWords: 22,
  cameraMaxWords: 14,
  audioMaxWords: 18,
  minTotalWords: 120,
  maxTotalWords: 200,
} as const;

export function ltxPromptWordBudget(durationSec: number): number {
  const seconds = Number.isFinite(durationSec) ? Math.max(1, durationSec) : 1;
  return Math.min(
    LTX_PROMPT_CONFIG.maxTotalWords,
    Math.max(LTX_PROMPT_CONFIG.minTotalWords, Math.round(80 + seconds * 10)),
  );
}

const LTX_CAMERA_TEXT = {
  static: "stays locked off throughout the shot",
  pan_left: "makes a slow pan left to reveal the result",
  pan_right: "makes a slow pan right to reveal the result",
  tilt_up: "makes a slow tilt up to reveal the result",
  tilt_down: "makes a slow tilt down to reveal the result",
  push_in: "makes a slow dolly in to reveal the result",
  pull_out: "makes a slow dolly out to reveal the result",
  tracking: "uses a side tracking shot to follow the movement",
  handheld: "uses a gentle handheld move to follow the movement",
  crane: "uses a slow crane move to reveal the result",
  orbit: "makes a slow orbit around the subject",
  zoom_in: "makes a slow zoom in to reveal the result",
  zoom_out: "makes a slow zoom out to reveal the result",
} satisfies Record<VideoDesc["cameraMovement"], string>;

/** Stable LTX temporal/artifact suppression vocabulary from the model guide. */
export const LTX_ARTIFACT_NEGATIVE = [
  "morphing",
  "distortion",
  "warping",
  "flicker",
  "jitter",
  "stutter",
  "shaky camera",
  "erratic motion",
  "temporal artifacts",
  "frame blending",
  "duplicate subject",
  "jump cut",
  "teleport",
] as const;

function ltxClause(value: string, maxWords: number): string {
  const clean = value
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const words = clean.split(" ");
  return words.length <= maxWords ? clean : words.slice(0, maxWords).join(" ");
}

function ltxSentence(value: string): string {
  return `${value.replace(/[.!?]+$/g, "").trim()}.`;
}

function ltxWordCount(sentences: string[]): number {
  return sentences.join(" ").split(/\s+/).filter(Boolean).length;
}

function ltxNegative(input: VideoPromptInput): string {
  const supplied = [input.negative ?? "", NO_ONSCREEN_TEXT]
    .join(",")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return [...new Set([...supplied, ...LTX_ARTIFACT_NEGATIVE])].join(", ");
}

function ltxAudioCue(input: VideoPromptInput): string {
  const dialogue = input.desc.dialogue
    .filter((item) => item.line.trim())
    .slice(0, 2)
    .map((item) => {
      const speaker =
        item.speaker.trim() || (item.kind === "narration" ? "The narrator" : "A character");
      const line = ltxClause(item.line.replace(/"/g, ""), 14);
      return `${speaker} says: "${line}"`;
    });
  const ambient = input.desc.soundEffects.map((effect) => ltxClause(effect, 8)).filter(Boolean);
  const cues = [
    ...dialogue,
    ambient.length > 0 ? `ambient sound of ${ambient.join(" and ")}` : "",
  ].filter(Boolean);
  return cues.length > 0
    ? `${cues.join(" and ")} at a soft volume`
    : "quiet ambient sound at a soft volume";
}

export function renderLtxParagraph(input: VideoPromptInput): VideoPromptRenderResult {
  const subject = ltxClause(input.assetNames[0] || input.desc.visual || "the subject", 10);
  const identityLock = input.styleFragment
    ? ltxClause(input.styleFragment, LTX_PROMPT_CONFIG.identityLockMaxWords)
    : "";
  const scene = ltxClause(
    input.desc.scene || input.desc.visual || "the setting",
    LTX_PROMPT_CONFIG.sceneMaxWords,
  );
  const action = ltxClause(
    input.desc.characterAction || input.desc.visual || "moves through the shot",
    LTX_PROMPT_CONFIG.actionMaxWords,
  );
  const shot = SHOT_SIZE_TEXT[input.desc.shotSize];
  const camera = ltxClause(
    LTX_CAMERA_TEXT[input.desc.cameraMovement],
    LTX_PROMPT_CONFIG.cameraMaxWords,
  );
  const audio = input.supportsAudio
    ? ltxClause(ltxAudioCue(input), LTX_PROMPT_CONFIG.audioMaxWords)
    : "";
  // The model-facing prompt is one chronological paragraph. Begin with the
  // primary motion, then anchor identity/setting, camera evolution, and only
  // capability-backed audio. Labels are intentionally not sent to the model.
  const positiveSentences = [
    ltxSentence(`${subject} immediately ${action}`),
    identityLock ? ltxSentence(identityLock) : "",
    ltxSentence(`A ${shot} shows ${subject} in ${scene}`),
    ltxSentence(`The camera ${camera}`),
    audio ? ltxSentence(`The audio carries ${audio}`) : "",
  ].filter(Boolean);
  if (ltxWordCount(positiveSentences) > ltxPromptWordBudget(input.durationSec)) {
    throw new Error("ltx_prompt_budget_invariant_failed");
  }
  const negative = ltxNegative(input);
  const prompt = positiveSentences.join(" ");

  const images = input.firstFramePath
    ? [input.firstFramePath]
    : (input.referenceImagePaths ?? []).slice(0, 2);
  return { prompt, negativePrompt: negative, images, durationSec: input.durationSec };
}

const H3_MAX_PROMPT_CHARS = 7000;
const H3_REFERENCE_ROLES = [
  "character identity",
  "scene",
  "prop",
  "style",
  "atmosphere",
  "character identity",
  "scene",
  "prop",
  "style",
] as const;

function h3Clause(value: string, fallback: string): string {
  return (value || fallback)
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function h3AudioInstructions(input: VideoPromptInput): string {
  const dialogue = input.desc.dialogue
    .filter((item) => item.line.trim())
    .map((item) => {
      const speaker =
        item.speaker.trim() || (item.kind === "narration" ? "The narrator" : "A character");
      return `${speaker} says: "${h3Clause(item.line.replace(/"/g, ""), "")}"`;
    });
  const effects = input.desc.soundEffects.map((effect) => h3Clause(effect, "")).filter(Boolean);
  const cues = [
    dialogue.length > 0 ? `Dialogue: ${dialogue.join("; ")}` : "",
    effects.length > 0 ? `Environment and effects: ${effects.join(", ")}` : "",
  ].filter(Boolean);
  return cues.length > 0 ? cues.join(". ") : "Ambient sound remains natural and restrained.";
}

function h3SectionsText(
  referenceLines: string[],
  storyboard: string,
  audio: string | null,
  negative: string | null,
): string {
  return [
    referenceLines.length > 0
      ? ["REFERENCE IMAGE ROLES", ...referenceLines].join("\n")
      : "REFERENCE IMAGE ROLES\nNo reference image roles supplied.",
    storyboard,
    audio ? `AUDIO INSTRUCTIONS\n${audio}` : "",
    negative ? `NEGATIVE\n${negative}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function renderMinimaxH3(input: VideoPromptInput): VideoPromptRenderResult {
  const referencePaths = (input.referenceImagePaths ?? []).slice(0, 9);
  const referenceCount = Math.min(9, Math.max(referencePaths.length, input.assetNames.length));
  const referenceLines = Array.from({ length: referenceCount }, (_, index) => {
    const role = H3_REFERENCE_ROLES[index] ?? "visual reference";
    const subject = h3Clause(input.assetNames[index] ?? "", `reference image ${index + 1}`);
    return `Reference ${index + 1} | role: ${role} | subject: ${subject}`;
  });

  const duration = Math.max(1, Number.isFinite(input.durationSec) ? input.durationSec : 1);
  const midpoint = Number((duration / 2).toFixed(2));
  const scene = h3Clause(input.desc.scene, input.desc.visual || "the scene");
  const visual = h3Clause(input.desc.visual, scene);
  const action = h3Clause(input.desc.characterAction, "the subject moves through the shot");
  const camera = CAMERA_TEXT[input.desc.cameraMovement] ?? CAMERA_TEXT.static;
  const storyboard = [
    "TIME-CODE STORYBOARD",
    `[0 to ${midpoint} seconds] Establish ${scene}; ${SHOT_SIZE_TEXT[input.desc.shotSize] ?? "medium shot"}.`,
    `[${midpoint} to ${duration} seconds] ${visual}; ${action}; ${camera}.`,
  ].join("\n");

  let audio: string | null = `AUDIO INSTRUCTIONS\n${h3AudioInstructions(input)}`;
  let negative: string | null =
    "no readable text, no logos, no watermark, no flicker, no duplicate subjects, no deformed anatomy";
  let prompt = h3SectionsText(referenceLines, storyboard, audio, negative);

  if (prompt.length > H3_MAX_PROMPT_CHARS) {
    negative = null;
    prompt = h3SectionsText(referenceLines, storyboard, audio, negative);
  }
  if (prompt.length > H3_MAX_PROMPT_CHARS) {
    audio = null;
    prompt = h3SectionsText(referenceLines, storyboard, audio, negative);
  }
  while (prompt.length > H3_MAX_PROMPT_CHARS && referenceLines.length > 0) {
    referenceLines.pop();
    prompt = h3SectionsText(referenceLines, storyboard, audio, negative);
  }

  return {
    prompt,
    images: referencePaths,
    durationSec: input.durationSec,
  };
}

registerVideoPromptRenderer("ltx_paragraph", renderLtxParagraph);
registerVideoPromptRenderer("minimax_h3_reference", renderMinimaxH3);
registerVideoPromptRenderer("multi_reference", renderMultiReference);
registerVideoPromptRenderer("first_frame", renderFirstFrame);
registerVideoPromptRenderer("first_last_frame", renderFirstLastFrame);
registerVideoPromptRenderer("seedance_2", renderSeedance2);
registerVideoPromptRenderer("wan_2_6_single_image", renderWanSingleImage);

export function buildVideoPrompt(
  format: VideoPromptFormat,
  input: VideoPromptInput,
): BuiltVideoPrompt {
  const renderer = videoPromptRenderers[format];
  if (!renderer) throw new Error(`No video prompt renderer registered for ${format}`);
  return { format, ...renderer(input) };
}
