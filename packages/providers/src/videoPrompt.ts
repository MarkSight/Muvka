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
  /** present when the format consumes keyframes */
  firstFramePath?: string | null;
  lastFramePath?: string | null;
  referenceImagePaths?: string[];
}

export interface BuiltVideoPrompt {
  format: VideoPromptFormat;
  prompt: string;
  /** image inputs in the order the model expects */
  images: string[];
  durationSec: number;
}

const SHOT_SIZE_TEXT: Record<string, string> = {
  extreme_wide: "extreme wide shot",
  wide: "wide shot",
  full: "full shot",
  medium: "medium shot",
  medium_close: "medium close-up",
  close_up: "close-up",
  extreme_close_up: "extreme close-up",
};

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

export function buildVideoPrompt(
  format: VideoPromptFormat,
  input: VideoPromptInput,
): BuiltVideoPrompt {
  switch (format) {
    case "multi_reference": {
      // References carry identity; the prompt names each reference's role.
      const refs = input.referenceImagePaths ?? [];
      const roleLines = input.assetNames.map((name, i) => `[Image ${i + 1}] is ${name}.`);
      const prompt = [...roleLines, ...corePromptParts(input, true)].join(" ");
      return { format, prompt, images: refs, durationSec: input.durationSec };
    }
    case "first_frame": {
      // The keyframe carries all appearance; describe only motion and sound.
      if (!input.firstFramePath) throw new Error("first_frame format requires a first frame image");
      const prompt = corePromptParts(input, false).join(" ");
      return { format, prompt, images: [input.firstFramePath], durationSec: input.durationSec };
    }
    case "first_last_frame": {
      if (!input.firstFramePath || !input.lastFramePath) {
        throw new Error("first_last_frame format requires both keyframes");
      }
      const prompt = [
        "Transition from the first frame to the last frame.",
        ...corePromptParts(input, false),
        "No new elements may appear mid-shot.",
      ].join(" ");
      return {
        format,
        prompt,
        images: [input.firstFramePath, input.lastFramePath],
        durationSec: input.durationSec,
      };
    }
    case "seedance_2": {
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
        format,
        prompt: style + segments.join(" -- "),
        images: refs,
        durationSec: input.durationSec,
      };
    }
    case "wan_2_6_single_image": {
      // Single image-to-video: one first-frame image, concise motion prompt.
      if (!input.firstFramePath)
        throw new Error("wan_2_6_single_image requires a first frame image");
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
        format,
        prompt: motion,
        images: [input.firstFramePath],
        durationSec: input.durationSec,
      };
    }
  }
}
