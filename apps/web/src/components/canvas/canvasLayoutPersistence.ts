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
  /** writes a full blob; must resolve (never throw) with an outcome so the
   *  writer can distinguish a version conflict from any other failure */
  write: (blob: Record<string, unknown>) => Promise<LayoutWriteOutcome>;
  /** debounce delay in ms; defaults to 600 (matches the existing position/viewport saver) */
  delayMs?: number;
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
 * patch onto the last-known blob and sends it once; a 409 re-reads, re-merges
 * onto the fresh blob, and retries exactly once — a second conflict (or any
 * non-conflict failure) is given up on silently, keeping the in-memory state
 * (never throws, never surfaces a blocking error to the caller).
 */
export function createLayoutWriter(deps: LayoutWriterDeps): LayoutWriter {
  const delayMs = deps.delayMs ?? DEFAULT_DELAY_MS;
  let pendingPatch: Record<string, unknown> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastKnownBlob: Record<string, unknown> | null = null;
  let inFlight: Promise<void> | null = null;

  const runWrite = async (): Promise<void> => {
    const patch = pendingPatch;
    pendingPatch = null;
    if (!patch) return;

    const base = lastKnownBlob ?? (await deps.read());
    const nextBlob = withPrunedMediaRatios(mergeLayoutBlob(base, patch), deps.liveMediaRatioKeys);
    const first = await deps.write(nextBlob);
    if (first.ok) {
      lastKnownBlob = nextBlob;
      return;
    }
    if (!first.conflict) {
      // L9-c: non-conflict failure — silently give up, matching today's behavior.
      lastKnownBlob = nextBlob;
      return;
    }

    // L9-b: version conflict — re-read, re-merge onto the fresh blob, retry once.
    const fresh = await deps.read();
    const retryBlob = withPrunedMediaRatios(mergeLayoutBlob(fresh, patch), deps.liveMediaRatioKeys);
    const second = await deps.write(retryBlob);
    // Whether the retry succeeds or conflicts again, keep the best-known
    // in-memory state and never throw — a second conflict is not retried.
    lastKnownBlob = retryBlob;
    void second;
  };

  const scheduleFlush = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      inFlight = runWrite().finally(() => {
        inFlight = null;
      });
    }, delayMs);
  };

  return {
    queue(patch: Record<string, unknown>) {
      pendingPatch = pendingPatch ? mergeLayoutBlob(pendingPatch, patch) : patch;
      scheduleFlush();
    },
    async flush() {
      clearTimeout(timer);
      timer = undefined;
      if (inFlight) await inFlight;
      await runWrite();
    },
  };
}
