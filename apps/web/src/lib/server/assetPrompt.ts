import type { ArtManualAssetType } from "./styleManual";

export const THREE_VIEW_POSE_NAMES = ["正面全身", "半身近景", "战斗姿态"] as const;
export type ThreeViewPoseName = (typeof THREE_VIEW_POSE_NAMES)[number];

/** Build a deterministic single-pose prompt from a character three-view sheet. */
export function buildThreeViewPosePrompt(source: string, pose: ThreeViewPoseName): string {
  const description = source.trim();
  return [
    `从三视图参考图中只取一个身位：${pose}。`,
    "保持同一角色身份、脸部特征、发型、服装、材质与配色。",
    "画面只出现一个角色，不得出现并排多身位、三视图或角色设定表。",
    description,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Deterministic asset-prompt structure checks and compiler.
 *
 * Asset prompt *authoring* (LLM polish + style-section injection) is owned
 * exclusively by the standard service `promptGeneration.ts::resolveObjectPrompt`
 * — the former `polishAssetImagePrompt` / `ensure*Polished` chain was retired
 * when every entry point was unified onto that service. Only the deterministic
 * helpers it still depends on live here:
 *  - `promptLooksPolished` / `compileAssetImagePrompt`: the post-LLM structure
 *    guard and fallback compiler used by the standard service, and re-applied
 *    by `promptInjectionPolicy.ts::structuredAssetPrompt` at image-dispatch
 *    time as a second, defense-in-depth gate — the standard service authors
 *    `assets.prompt` asynchronously with no ordering guarantee against an
 *    image-generation task for the same object, so a dispatch-time check is
 *    the only way to guarantee the turnaround structure survives that race.
 *  - `isArtManualAssetType`: asset-type narrowing reused by the asset-extraction
 *    worker and by the same dispatch-time gate.
 */

export function isArtManualAssetType(type: string): type is ArtManualAssetType {
  return type === "character" || type === "scene" || type === "prop";
}

function looksLikeTurnaround(prompt: string): boolean {
  return /character design sheet|turnaround|multi-?view|\b(?:three|four)\s+views?\b|front view|side view|back view|三视图|四视图|多视图/i.test(
    prompt,
  );
}

function looksLikePropSheet(prompt: string): boolean {
  return /道具设定图|prop design sheet|object design sheet|pure still life|纯道具静物|front view|side view|back view|detail closeup|四宫格|2×2|2x2/i.test(
    prompt,
  );
}

function looksLikeSceneConcept(prompt: string): boolean {
  return /场景主视图|场景概念图|scene concept|single (?:view|image)|hero shot|representative angle|前\/中\/后景|前中后景|no characters|严禁出现任何人物/i.test(
    prompt,
  );
}

export function promptLooksPolished(
  type: string,
  prompt: string,
  options: { requireSheet?: boolean } = {},
): boolean {
  // F-01: the turnaround/prop-sheet structure is only mandatory for callers
  // that explicitly want a design sheet. Need-based single-image generation
  // (the production planner's default) passes requireSheet: false.
  const requireSheet = options.requireSheet ?? true;
  if (!requireSheet && (type === "character" || type === "prop")) {
    return prompt.trim().length > 0;
  }
  if (type === "character") return looksLikeTurnaround(prompt);
  if (type === "prop") return looksLikePropSheet(prompt);
  if (type === "scene") return looksLikeSceneConcept(prompt);
  return true;
}

/**
 * Deterministically compile a reusable asset prompt without another LLM call.
 * `sheet: true` (legacy default) produces the multi-view design sheet; the
 * need-based planner passes `sheet: false` to request one usable image.
 */
export function compileAssetImagePrompt(
  type: string,
  source: string,
  options: { sheet?: boolean } = {},
): string {
  const sheet = options.sheet ?? true;
  const cleaned = source.trim();
  if (type === "character") {
    if (!sheet) {
      return [
        "single character illustration, one pose, full body head to toe",
        cleaned,
        "consistent face, hair, outfit and proportions",
        "neutral clean background, soft cinematic lighting",
        "no text, no labels, no subtitles, no watermark, no UI",
        "图中不要有任何文字",
      ]
        .filter(Boolean)
        .join(", ");
    }
    return [
      "character design sheet, character turnaround",
      cleaned,
      "16:9 canvas",
      "portrait close-up + front view + side view + back view in one image",
      "full body head to toe, complete head and feet, consistent face, hair, outfit and proportions",
      "neutral clean background, soft cinematic lighting",
      "no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  if (type === "prop") {
    if (!sheet) {
      return [
        "product still life, isolated single object",
        cleaned,
        "clear silhouette, material, color and scale cues, neutral clean background",
        "no characters, no hands, no text, no labels, no subtitles, no watermark, no UI",
        "图中不要有任何文字",
      ]
        .filter(Boolean)
        .join(", ");
    }
    return [
      "prop design sheet, object design sheet, isolated pure still life",
      cleaned,
      "16:9 canvas",
      "2x2 layout: hero view, front view, side/back view, detail close-up",
      "clear silhouette, material, color and scale cues, neutral clean background",
      "no characters, no hands, no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  if (type === "scene") {
    return [
      "scene concept art, environment key visual, single representative wide view",
      cleaned,
      "16:9 canvas",
      "foreground midground background depth, architecture and atmosphere clearly shown",
      "cinematic lighting, coherent color palette",
      "no text, no labels, no subtitles, no watermark, no UI",
      "图中不要有任何文字",
    ]
      .filter(Boolean)
      .join(", ");
  }
  return cleaned;
}
