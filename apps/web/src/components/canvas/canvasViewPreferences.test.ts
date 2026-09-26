/**
 * 画布布局 `view` 段的行为契约：旧 blob 逐字段回落、合并保旧，以及防抖写入器的 409 重试。
 *
 * fixture：写入器用假 `read`/`write` 记录调用，`delayMs: 600` 配合假定时器推进；不碰真网络。
 * golden：`inspectorWidth` 的 280 / 640 是 `INSPECTOR_WIDTH_RANGE` 的上下界，320 是
 * `DEFAULT_INSPECTOR_WIDTH`，都取自 `canvasViewModel.ts`，改界会连带改这几条断言。
 * 来源：`docs/designs/2026-08-12-无限画布瀑布视图.md` 的 L1（旧 blob 回落）与 D-021（布局持久化）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LayoutWriteOutcome } from "./canvasLayoutPersistence";
import { createLayoutWriter } from "./canvasLayoutPersistence";
import { DEFAULT_VIEW_PREFS, mergeLayoutBlob, parseViewPrefs } from "./canvasViewPreferences";

describe("parseViewPrefs — old-blob defaults (L1)", () => {
  it("an empty object falls back to every default", () => {
    expect(parseViewPrefs({})).toEqual(DEFAULT_VIEW_PREFS);
  });

  it("undefined/null blobs fall back to every default, never throw", () => {
    expect(() => parseViewPrefs(undefined)).not.toThrow();
    expect(parseViewPrefs(undefined)).toEqual(DEFAULT_VIEW_PREFS);
    expect(parseViewPrefs(null)).toEqual(DEFAULT_VIEW_PREFS);
  });

  it("L1-a: a real legacy blob (positions/viewport only, no view key) defaults to waterfall", () => {
    const legacy = { positions: { "sb:1": { x: 10, y: 20 } }, viewport: { x: 0, y: 0, scale: 1 } };
    expect(parseViewPrefs(legacy)).toEqual(DEFAULT_VIEW_PREFS);
  });

  it("L1-b: view.mode = 'waterfall' is honored", () => {
    expect(parseViewPrefs({ view: { mode: "waterfall" } }).mode).toBe("waterfall");
  });

  it("L1-c: view.mode = 'graph' is honored", () => {
    expect(parseViewPrefs({ view: { mode: "graph" } }).mode).toBe("graph");
  });

  it("L1-d: an unknown view.mode string falls back to waterfall, not an error", () => {
    expect(parseViewPrefs({ view: { mode: "spreadsheet" } }).mode).toBe("waterfall");
  });

  it("an invalid density falls back to comfortable", () => {
    expect(parseViewPrefs({ view: { density: "huge" } }).density).toBe("comfortable");
  });

  it("inspectorWidth is clamped into range when it is a number out of bounds", () => {
    expect(parseViewPrefs({ view: { inspectorWidth: 10 } }).inspectorWidth).toBe(280);
    expect(parseViewPrefs({ view: { inspectorWidth: 5000 } }).inspectorWidth).toBe(640);
  });

  it("a non-numeric inspectorWidth falls back to the default width", () => {
    expect(parseViewPrefs({ view: { inspectorWidth: "wide" } }).inspectorWidth).toBe(320);
  });
});

describe("mergeLayoutBlob — old-data-safe shallow merge (D-021)", () => {
  it("preserves positions/viewport and an unrecognized future field while writing `view`", () => {
    const base = {
      positions: { "sb:1": { x: 1, y: 2 } },
      viewport: { x: 0, y: 0, scale: 1 },
      __future: { fromNewerClient: true },
    };
    const merged = mergeLayoutBlob(base, { view: { mode: "waterfall" } });
    expect(merged.positions).toEqual(base.positions);
    expect(merged.viewport).toEqual(base.viewport);
    expect(merged.__future).toEqual(base.__future);
    expect(merged.view).toEqual({ mode: "waterfall" });
  });

  it("merges `positions` key-by-key instead of replacing the whole object", () => {
    const base = { positions: { "sb:1": { x: 1, y: 2 }, "sb:2": { x: 3, y: 4 } } };
    const merged = mergeLayoutBlob(base, { positions: { "sb:2": { x: 99, y: 99 } } });
    expect(merged.positions).toEqual({
      "sb:1": { x: 1, y: 2 },
      "sb:2": { x: 99, y: 99 },
    });
  });

  it("a non-object base is treated as {}", () => {
    expect(mergeLayoutBlob(null as unknown as Record<string, unknown>, { a: 1 })).toEqual({ a: 1 });
  });
});

describe("createLayoutWriter — debounce, merge-before-write, 409 retry (L9)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function fakeDeps(writeResults: LayoutWriteOutcome[], initialBlob: Record<string, unknown> = {}) {
    let blob = initialBlob;
    const writeCalls: Record<string, unknown>[] = [];
    const readCalls: number[] = [];
    const write = vi.fn(async (next: Record<string, unknown>) => {
      writeCalls.push(next);
      const outcome = writeResults[writeCalls.length - 1] ?? { ok: true };
      if (outcome.ok) blob = next;
      return outcome;
    });
    const read = vi.fn(async () => {
      readCalls.push(1);
      return blob;
    });
    return { read, write, writeCalls, readCalls };
  }

  it("multiple queue() calls before the debounce fires collapse into a single write", async () => {
    const { read, write, writeCalls } = fakeDeps([{ ok: true }]);
    const writer = createLayoutWriter({ read, write, delayMs: 600 });
    writer.queue({ view: { mode: "waterfall" } });
    writer.queue({ view: { mode: "waterfall", density: "compact" } });
    await vi.advanceTimersByTimeAsync(600);
    expect(writeCalls).toHaveLength(1);
    expect((writeCalls[0]?.view as Record<string, unknown>)?.density).toBe("compact");
  });

  it("flush() writes immediately without waiting for the debounce", async () => {
    const { read, write, writeCalls } = fakeDeps([{ ok: true }]);
    const writer = createLayoutWriter({ read, write, delayMs: 600 });
    writer.queue({ view: { mode: "graph" } });
    await writer.flush();
    expect(writeCalls).toHaveLength(1);
  });

  it("L9-b: a 409 re-reads, re-merges, and retries exactly once — two total write calls", async () => {
    const { read, write, writeCalls, readCalls } = fakeDeps(
      [{ ok: false, conflict: true }, { ok: true }],
      { positions: { "sb:1": { x: 1, y: 1 } } },
    );
    const writer = createLayoutWriter({ read, write, delayMs: 600 });
    writer.queue({ view: { mode: "waterfall" } });
    await vi.advanceTimersByTimeAsync(600);
    expect(writeCalls).toHaveLength(2);
    expect(readCalls.length).toBeGreaterThanOrEqual(1);
    // 重试时的底稿仍要带着没被动过的 positions 字段。
    expect(writeCalls[1]?.positions).toEqual({ "sb:1": { x: 1, y: 1 } });
  });

  it("L9-b: a second conflict is not retried again and never throws", async () => {
    const { read, write, writeCalls } = fakeDeps([
      { ok: false, conflict: true },
      { ok: false, conflict: true },
    ]);
    const writer = createLayoutWriter({ read, write, delayMs: 600 });
    writer.queue({ view: { mode: "waterfall" } });
    await expect(vi.advanceTimersByTimeAsync(600)).resolves.not.toThrow();
    expect(writeCalls).toHaveLength(2);
  });

  it("L9-c: a non-conflict failure is not retried", async () => {
    const { read, write, writeCalls } = fakeDeps([{ ok: false, conflict: false }]);
    const writer = createLayoutWriter({ read, write, delayMs: 600 });
    writer.queue({ view: { mode: "waterfall" } });
    await vi.advanceTimersByTimeAsync(600);
    expect(writeCalls).toHaveLength(1);
  });

  it("prunes mediaRatios to the live key set before every write", async () => {
    const { read, write, writeCalls } = fakeDeps([{ ok: true }]);
    const writer = createLayoutWriter({
      read,
      write,
      delayMs: 600,
      liveMediaRatioKeys: () => ["assets/live.png"],
    });
    writer.queue({ mediaRatios: { "assets/live.png": 1.5, "assets/stale.png": 0.8 } });
    await vi.advanceTimersByTimeAsync(600);
    expect(writeCalls[0]?.mediaRatios).toEqual({ "assets/live.png": 1.5 });
  });
});
