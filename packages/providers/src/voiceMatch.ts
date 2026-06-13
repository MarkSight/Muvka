import type { TtsModelDefSchema } from "@markartland/shared";
import type { z } from "zod";

type Voice = z.infer<typeof TtsModelDefSchema>["voices"][number];

export interface VoiceMatchProfile {
  name: string;
  gender: string;
  age: string;
  personality: string;
  identity: string;
  description: string;
}

/**
 * Deterministic voice auto-matching used by the voice-binding skill and the
 * task worker. Scoring: gender (strong) → age (medium) → personality/identity
 * keywords against the voice's style hint (weak). Highest score wins; ties go
 * to the earlier voice in the provider's list (stable).
 */
export function matchVoice(profile: VoiceMatchProfile, voices: Voice[]): Voice | null {
  if (voices.length === 0) return null;
  let best: { voice: Voice; score: number } | null = null;

  const profileText =
    `${profile.personality} ${profile.identity} ${profile.description}`.toLowerCase();

  for (const voice of voices) {
    let score = 0;
    const gender = profile.gender.toLowerCase();
    const vGender = voice.gender.toLowerCase();
    if (gender && vGender) {
      if (vGender === gender || vGender === "neutral") score += gender === vGender ? 100 : 20;
      else continue; // hard mismatch — never bind a wrong-gender voice
    }
    const age = profile.age.toLowerCase();
    if (age && voice.ageHint) {
      if (
        voice.ageHint
          .toLowerCase()
          .split(/\s+/)
          .some((w) => age.includes(w))
      )
        score += 30;
    }
    for (const word of voice.styleHint.toLowerCase().split(/\s+/)) {
      if (word.length >= 4 && profileText.includes(word)) score += 10;
    }
    if (!best || score > best.score) best = { voice, score };
  }
  return best?.voice ?? null;
}
