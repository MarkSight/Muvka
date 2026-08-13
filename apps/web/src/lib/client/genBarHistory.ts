/**
 * Prompt presets and per-targetKind history, stored locally.
 *
 * No server-side table - presets/history are desktop-local convenience. History
 * is a rolling window written only after a successful generation/accept, with
 * adjacent dedup so the same text repeated three times in a row enters once.
 */

import type { PromptTargetKind } from "@markartland/shared";

export const PROMPT_HISTORY_WINDOW = 20;

const PRESET_PREFIX = "mal:preset:";
const HISTORY_PREFIX = "mal:prompthistory:";

export interface PromptPreset {
  name: string;
  text: string;
}

function presetKey(projectId: string): string {
  return `${PRESET_PREFIX}${projectId}`;
}

function historyKey(projectId: string, targetKind: PromptTargetKind): string {
  return `${HISTORY_PREFIX}${projectId}:${targetKind}`;
}

function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function listPresets(projectId: string): PromptPreset[] {
  if (typeof window === "undefined") return [];
  try {
    const arr = safeParse<unknown[]>(window.localStorage.getItem(presetKey(projectId)), []);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (item): item is PromptPreset =>
          !!item &&
          typeof item === "object" &&
          typeof (item as PromptPreset).name === "string" &&
          typeof (item as PromptPreset).text === "string",
      )
      .slice(0, 100);
  } catch {
    return [];
  }
}

export function savePreset(projectId: string, name: string, text: string): void {
  if (typeof window === "undefined") return;
  const trimmedName = name.trim();
  if (!trimmedName) return;
  try {
    const existing = listPresets(projectId);
    const next = [
      ...existing.filter((item) => item.name !== trimmedName),
      { name: trimmedName, text },
    ];
    window.localStorage.setItem(presetKey(projectId), JSON.stringify(next));
  } catch {
    // best-effort
  }
}

export function deletePreset(projectId: string, name: string): void {
  if (typeof window === "undefined") return;
  try {
    const existing = listPresets(projectId);
    const next = existing.filter((item) => item.name !== name);
    window.localStorage.setItem(presetKey(projectId), JSON.stringify(next));
  } catch {
    // best-effort
  }
}

export function listHistory(projectId: string, targetKind: PromptTargetKind): string[] {
  if (typeof window === "undefined") return [];
  try {
    const arr = safeParse<unknown[]>(
      window.localStorage.getItem(historyKey(projectId, targetKind)),
      [],
    );
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, PROMPT_HISTORY_WINDOW);
  } catch {
    return [];
  }
}

export function pushHistory(projectId: string, targetKind: PromptTargetKind, text: string): void {
  if (typeof window === "undefined") return;
  const trimmed = (text ?? "").trim();
  if (!trimmed) return;
  try {
    const existing = listHistory(projectId, targetKind);
    if (existing.length > 0 && existing[0] === trimmed) return; // adjacent dedup
    const next = [trimmed, ...existing].slice(0, PROMPT_HISTORY_WINDOW);
    window.localStorage.setItem(historyKey(projectId, targetKind), JSON.stringify(next));
  } catch {
    // best-effort
  }
}
