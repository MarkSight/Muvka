/**
 * Composer drafts (草稿系统, 2026-09-24).
 *
 * Every unsent draft is kept per session — the new-session draft under the
 * `new` slot, a committed session's next-turn draft under its thread id — so
 * switching sessions, refreshing or closing the tab never loses a prompt or
 * its references, and reopening a session from the rail restores exactly what
 * was left there. Drafts are a per-viewer convenience: they live in
 * localStorage (one JSON map per user), every read/write is guarded, and an
 * unreadable entry is dropped instead of crashing the composer. Media
 * references stay server ids — the submit API re-validates them.
 */

import type { CreationScopeSelection, GenerationRecipe } from "@markartland/shared";

export const DRAFT_STORAGE_PREFIX = "mal.creation.drafts.v1:";
export const NEW_SESSION_DRAFT = "new";
/** Oldest drafts beyond this are evicted on write. */
export const MAX_DRAFTS = 40;

export interface StoredDraft {
  /** Thread id, or `new` for the uncommitted new-session draft. */
  slot: string;
  recipe: GenerationRecipe;
  scope: CreationScopeSelection;
  updatedAt: number;
}

type DraftMap = Record<string, StoredDraft>;

export function draftSlot(threadId: string | null): string {
  return threadId ?? NEW_SESSION_DRAFT;
}

/**
 * Worth keeping: the prompt holds real text (a letter or digit in any
 * script). Whitespace, punctuation-only or reference-only cards are "empty"
 * to the creator and are never stored — nor listed if an older build did.
 */
export function isMeaningfulDraft(recipe: GenerationRecipe): boolean {
  return /[\p{L}\p{N}]/u.test(recipe.prompt.text);
}

function looksLikeDraft(value: unknown): value is StoredDraft {
  if (!value || typeof value !== "object") return false;
  const draft = value as Partial<StoredDraft>;
  const recipe = draft.recipe as Partial<GenerationRecipe> | undefined;
  return (
    typeof draft.slot === "string" &&
    typeof draft.updatedAt === "number" &&
    !!recipe &&
    (recipe.modality === "image" || recipe.modality === "video") &&
    typeof recipe.prompt?.text === "string" &&
    Array.isArray(recipe.inputs) &&
    !!draft.scope &&
    (draft.scope.kind === "private" || draft.scope.kind === "project")
  );
}

function readMap(storage: Storage | undefined, userId: string): DraftMap {
  if (!storage) return {};
  try {
    const raw = storage.getItem(`${DRAFT_STORAGE_PREFIX}${userId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const map: DraftMap = {};
    for (const [slot, value] of Object.entries(parsed)) {
      if (looksLikeDraft(value) && value.slot === slot && isMeaningfulDraft(value.recipe)) {
        map[slot] = value;
      }
    }
    return map;
  } catch {
    return {};
  }
}

function writeMap(storage: Storage | undefined, userId: string, map: DraftMap): void {
  if (!storage) return;
  try {
    const key = `${DRAFT_STORAGE_PREFIX}${userId}`;
    if (Object.keys(map).length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(map));
  } catch {
    // Quota / privacy mode: the draft simply is not persisted.
  }
}

/** All drafts of the user, most recently edited first. */
export function listDrafts(storage: Storage | undefined, userId: string): StoredDraft[] {
  return Object.values(readMap(storage, userId)).sort((a, b) => b.updatedAt - a.updatedAt);
}

export function readDraft(
  storage: Storage | undefined,
  userId: string,
  threadId: string | null,
): StoredDraft | null {
  return readMap(storage, userId)[draftSlot(threadId)] ?? null;
}

/** Saves a meaningful draft; an empty one clears the slot instead. */
export function saveDraft(
  storage: Storage | undefined,
  userId: string,
  threadId: string | null,
  recipe: GenerationRecipe,
  scope: CreationScopeSelection,
  now: number = Date.now(),
): void {
  const map = readMap(storage, userId);
  const slot = draftSlot(threadId);
  if (!isMeaningfulDraft(recipe)) {
    if (!(slot in map)) return;
    delete map[slot];
    writeMap(storage, userId, map);
    return;
  }
  map[slot] = { slot, recipe, scope, updatedAt: now };
  const kept = Object.values(map)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_DRAFTS);
  writeMap(storage, userId, Object.fromEntries(kept.map((draft) => [draft.slot, draft])));
}

export function removeDraft(
  storage: Storage | undefined,
  userId: string,
  threadId: string | null,
): void {
  const map = readMap(storage, userId);
  const slot = draftSlot(threadId);
  if (!(slot in map)) return;
  delete map[slot];
  writeMap(storage, userId, map);
}
