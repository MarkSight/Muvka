import type { ArtManualAssetType } from "./styleManual";

/**
 * Deterministic asset-prompt structure checks and compiler.
 *
 * Asset prompt *authoring* (LLM polish + style-section injection) is owned
 * exclusively by the standard service `promptGeneration.ts::resolveObjectPrompt`
 * — the former `polishAssetImagePrompt` / `ensure*Polished` chain was retired
 * when every entry point was unified onto that service. Only the deterministic
 * helpers it still depends on live here:
 *  - `promptLooksPolished` / `compileAssetImagePrompt`: the post-LLM structure
 *    guard and fallback compiler used by the standard service.
 *  - `isArtManualAssetType`: asset-type narrowing reused by the asset-extraction
 *    worker.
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

export function promptLooksPolished(type: string, prompt: string): boolean {
  if (type === "character") return looksLikeTurnaround(prompt);
  if (type === "prop") return looksLikePropSheet(prompt);
  if (type === "scene") return looksLikeSceneConcept(prompt);
  return true;
}

/** Deterministically compile a reusable asset prompt without another LLM call. */
export function compileAssetImagePrompt(type: string, source: string): string {
  const cleaned = source.trim();
  if (type === "character") {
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
