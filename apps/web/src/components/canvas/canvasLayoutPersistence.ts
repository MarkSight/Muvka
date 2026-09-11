/*
 * Debounced layout-blob writer with old-data-safe merge and a single 409
 * (version conflict) retry. `read`/`write` are injected by the caller —
 * production wires them to the shared API client, tests inject a fake — so
 * this module itself never imports the query layer directly (D-028).
 */

import { pruneRatios } from "./canvasMediaRatio";
import { mergeLayoutBlob } from "./canvasViewPreferences";

export type LayoutWriteOutcome = { ok: true } | { ok: false; conflict: boolean };

export interface LayoutWriterDeps {
  /** reads the current server-side layout blob */
  read: () => Promise<Record<string, unknown>>;
  /** writes a full blob and reports whether the server rejected its version */
  write: (blob: Record<string, unknown>) => Promise<LayoutWriteOutcome>;
  /** debounce delay in ms; defaults to 600 (matches the existing position/viewport saver) */
  delayMs?: number;
  onError?: () => void;
  /** if provided, `mediaRatios` in the outgoing blob is pruned to these keys before every write */
  liveMediaRatioKeys?: () => string[];
}

export interface LayoutWriter {
  /** merges `patch` into the pending write and (re)schedules a debounced flush */
  queue: (patch: Record<string, unknown>) => void;
  /** cancels any pending debounce timer and writes immediately */
  flush: () => Promise<void>;
}

const DEFAULT_DELAY_MS = 600;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withPrunedMediaRatios(
  blob: Record<string, unknown>,
  liveMediaRatioKeys: (() => string[]) | undefined,
): Record<string, unknown> {
  if (!liveMediaRatioKeys || !isRecord(blob.mediaRatios)) return blob;
  const pruned = pruneRatios(blob.mediaRatios as Record<string, number>, liveMediaRatioKeys());
  return { ...blob, mediaRatios: pruned };
}

/**
 * Creates a debounced layout writer (L9): a normal write merges the pending
 * patch onto the current server blob and sends it once; a 409 re-reads,
 * re-merges onto the fresh blob, and retries exactly once. Any failure is
 * re-queued and reported to the caller so the UI can surface a non-blocking
 * save error while preserving the in-memory state.
 */
export function createLayoutWriter(deps: LayoutWriterDeps): LayoutWriter {
  const delayMs = deps.delayMs ?? DEFAULT_DELAY_MS;
  let pendingPatch: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail: Promise<void> = Promise.resolve();
  const runWrite = async () => {
    const patch = pendingPatch;
    pendingPatch = null;
    if (!patch) return;
    try {
      // Always re-read: another canvas write may have changed positions or preferences.
      const base = await deps.read();
      const next = withPrunedMediaRatios(mergeLayoutBlob(base, patch), deps.liveMediaRatioKeys);
      let result = await deps.write(next);
      if (!result.ok && result.conflict) {
        const fresh = await deps.read();
        result = await deps.write(
          withPrunedMediaRatios(mergeLayoutBlob(fresh, patch), deps.liveMediaRatioKeys),
        );
      }
      if (!result.ok) throw new Error("canvas_layout_save_failed");
    } catch (error) {
      pendingPatch = pendingPatch ? mergeLayoutBlob(patch, pendingPatch) : patch;
      deps.onError?.();
      throw error;
    }
  };
  const flush = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    const next = tail.then(runWrite, runWrite);
    tail = next.catch(() => {});
    return next;
  };
  return {
    queue(patch) {
      pendingPatch = pendingPatch ? mergeLayoutBlob(pendingPatch, patch) : patch;
      clearTimeout(timer);
      timer = setTimeout(() => {
        void flush().catch(() => {});
      }, delayMs);
    },
    flush,
  };
}
