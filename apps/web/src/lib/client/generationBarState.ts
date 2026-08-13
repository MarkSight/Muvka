/**
 * GenerationBar last-success parameter memory.
 *
 * Remembers the most recent SUCCESSFUL generation parameters per
 * project+targetKind so the bar opens with the user's habitual values.
 * Failures and cancels never write - they would freeze a broken config as the
 * "default". Reset clears only the current targetKind; other kinds keep theirs.
 */

import type { PromptTargetKind } from "@markartland/shared";

export const DEFAULT_CANDIDATE_COUNT = 4;

/**
 * D-004: `auto` enhance mode runs the candidate/review flow only when the
 * current text is at least this long. Short prompts go straight to the
 * existing direct-write path (industry experience: short text needs fewer
 * rewrites, long text benefits more from a review pass).
 */
export const AUTO_ENHANCE_THRESHOLD = 80;

export type EnhanceMode = "auto" | "on" | "off";

export interface GenerationBarMemory {
  aspect: string | null;
  durationOrCount: number | null;
  modelRef: string | null;
  candidateCount: number;
  enhanceMode: EnhanceMode;
  negativePromptEnabled: boolean;
}

const DEFAULT_MEMORY: GenerationBarMemory = {
  aspect: null,
  durationOrCount: null,
  modelRef: null,
  candidateCount: DEFAULT_CANDIDATE_COUNT,
  enhanceMode: "auto",
  negativePromptEnabled: false,
};

const KEY_PREFIX = "mal:genbar:";

function storageKey(projectId: string, targetKind: PromptTargetKind): string {
  return `${KEY_PREFIX}${projectId}:${targetKind}`;
}

function clampCandidateCount(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CANDIDATE_COUNT;
  return Math.min(Math.max(Math.floor(n), 1), 16);
}

function normalizeEnhanceMode(value: unknown): EnhanceMode {
  return value === "on" || value === "off" ? value : "auto";
}

function parseMemory(raw: string | null): GenerationBarMemory | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  return {
    aspect: typeof rec.aspect === "string" ? rec.aspect : null,
    durationOrCount:
      typeof rec.durationOrCount === "number" && Number.isFinite(rec.durationOrCount)
        ? rec.durationOrCount
        : null,
    modelRef: typeof rec.modelRef === "string" ? rec.modelRef : null,
    candidateCount: clampCandidateCount(rec.candidateCount),
    enhanceMode: normalizeEnhanceMode(rec.enhanceMode),
    negativePromptEnabled: rec.negativePromptEnabled === true,
  };
}

export function readGenerationBarMemory(
  projectId: string,
  targetKind: PromptTargetKind,
): GenerationBarMemory {
  if (typeof window === "undefined") return { ...DEFAULT_MEMORY };
  try {
    const stored = window.localStorage.getItem(storageKey(projectId, targetKind));
    const memory = parseMemory(stored);
    return memory ?? { ...DEFAULT_MEMORY };
  } catch {
    return { ...DEFAULT_MEMORY };
  }
}

export function writeGenerationBarMemory(
  projectId: string,
  targetKind: PromptTargetKind,
  memory: GenerationBarMemory,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      storageKey(projectId, targetKind),
      JSON.stringify({
        aspect: memory.aspect,
        durationOrCount: memory.durationOrCount,
        modelRef: memory.modelRef,
        candidateCount: clampCandidateCount(memory.candidateCount),
        enhanceMode: normalizeEnhanceMode(memory.enhanceMode),
        negativePromptEnabled: memory.negativePromptEnabled === true,
      }),
    );
  } catch {
    // localStorage may be unavailable (quota, private mode); best-effort.
  }
}

export function clearGenerationBarMemory(projectId: string, targetKind: PromptTargetKind): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(storageKey(projectId, targetKind));
  } catch {
    // best-effort
  }
}

export function defaultGenerationBarMemory(): GenerationBarMemory {
  return { ...DEFAULT_MEMORY };
}
