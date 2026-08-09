export const PER_SHOT_PROMPT_VERSION = "PER_SHOT_PROMPT_V1";

export interface PromoShotPrompt {
  index: number;
  durationSec: number;
  prompt: string;
}

/**
 * Persist multi-shot prompts as a readable, versioned document. The video
 * worker decodes this document and submits each shot separately; a single-shot
 * track keeps the historical plain prompt representation.
 */
export function encodePerShotPromptDocument(input: {
  narrative?: string | null;
  shots: Array<{ durationSec: number; prompt: string }>;
}): string {
  if (input.shots.length === 0) throw new Error("promo_shot_prompt_required");
  if (input.shots.length === 1) return input.shots[0]?.prompt.trim() ?? "";
  const sections = input.shots.map(
    (shot, index) =>
      `[SHOT ${index + 1} duration=${shot.durationSec}]\n${shot.prompt.trim()}\n[/SHOT ${index + 1}]`,
  );
  return [
    PER_SHOT_PROMPT_VERSION,
    input.narrative?.trim() ? `[NARRATIVE]\n${input.narrative.trim()}\n[/NARRATIVE]` : "",
    ...sections,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function decodePerShotPromptDocument(
  text: string,
  fallbackDurationSec: number,
): PromoShotPrompt[] {
  const source = text.trim();
  if (!source.startsWith(PER_SHOT_PROMPT_VERSION)) {
    return [{ index: 0, durationSec: fallbackDurationSec, prompt: source }];
  }
  const shots: PromoShotPrompt[] = [];
  const pattern = /\[SHOT (\d+) duration=([\d.]+)\]\n([\s\S]*?)\n\[\/SHOT \1\]/g;
  for (const match of source.matchAll(pattern)) {
    const ordinal = Number(match[1]);
    const durationSec = Number(match[2]);
    const prompt = match[3]?.trim() ?? "";
    if (
      !Number.isInteger(ordinal) ||
      ordinal < 1 ||
      !Number.isFinite(durationSec) ||
      durationSec <= 0 ||
      !prompt
    ) {
      throw new Error("promo_shot_prompt_invalid");
    }
    shots.push({ index: ordinal - 1, durationSec, prompt });
  }
  if (shots.length === 0 || shots.some((shot, index) => shot.index !== index)) {
    throw new Error("promo_shot_prompt_invalid");
  }
  return shots;
}

/** Existing successful candidates are ordered checkpoints for the same task. */
export function pendingPromoShots<T extends PromoShotPrompt>(
  shots: T[],
  succeededCandidateCount: number,
): T[] {
  if (!Number.isInteger(succeededCandidateCount) || succeededCandidateCount < 0) {
    throw new Error("promo_shot_checkpoint_invalid");
  }
  return shots.slice(Math.min(succeededCandidateCount, shots.length));
}
