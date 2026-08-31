import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { partitionCandidates, shouldRenderCandidateStrip } from "./mediaCandidateStripModel";

/* Branch table rows 6-8 of docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md. */

const stripSource = readFileSync(
  fileURLToPath(new URL("./MediaCandidateStrip.tsx", import.meta.url)),
  "utf8",
);

function candidate(id: string, state: string, createdAt: number, errorReason?: string) {
  return { id, state, createdAt, errorReason };
}

describe("candidate partitioning", () => {
  it("row 6: twelve failed takes produce zero tiles and one summary", () => {
    const all = Array.from({ length: 12 }, (_, i) =>
      candidate(`c${i}`, "failed", i, i === 3 ? "duration not valid for model" : ""),
    );
    const partition = partitionCandidates(all);
    expect(partition.visible).toEqual([]);
    expect(partition.failedCount).toBe(12);
    expect(partition.failureReason).toBe("duration not valid for model");
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 0,
        failedCount: 12,
        isAudio: false,
        hasBackfillEntry: false,
      }),
    ).toBe(true);
  });

  it("row 7: one succeeded plus one failed still renders, for the failure line", () => {
    const partition = partitionCandidates([
      candidate("ok", "succeeded", 2),
      candidate("bad", "failed", 1),
    ]);
    expect(partition.visible.map((c) => c.id)).toEqual(["ok"]);
    expect(partition.failedCount).toBe(1);
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        failedCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
      }),
    ).toBe(true);
  });

  it("row 8: an all-succeeded set behaves exactly as before", () => {
    const partition = partitionCandidates([
      candidate("a", "succeeded", 1),
      candidate("b", "succeeded", 3),
      candidate("c", "generating", 2),
    ]);
    expect(partition.visible.map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(partition.failedCount).toBe(0);
    expect(partition.failureReason).toBeNull();
  });

  it("keeps hiding a strip that would add nothing", () => {
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        failedCount: 0,
        isAudio: false,
        hasBackfillEntry: false,
      }),
    ).toBe(false);
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 0,
        failedCount: 0,
        isAudio: true,
        hasBackfillEntry: false,
      }),
    ).toBe(false);
    // a single audio candidate has no main preview elsewhere, so it stays
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        failedCount: 0,
        isAudio: true,
        hasBackfillEntry: false,
      }),
    ).toBe(true);
    // the backfill entry is a reason on its own
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 0,
        failedCount: 0,
        isAudio: false,
        hasBackfillEntry: true,
      }),
    ).toBe(true);
  });
});

describe("MediaCandidateStrip wiring (source tripwire)", () => {
  it("renders tiles from the visible set only", () => {
    expect(stripSource).toContain(
      'import { partitionCandidates, shouldRenderCandidateStrip } from "./mediaCandidateStripModel"',
    );
    expect(stripSource).not.toContain("sorted.map");
    expect(stripSource.match(/visible\.map\(\(candidate\) => \{/g)?.length).toBe(2);
    expect(stripSource).toContain('data-testid="candidate-failure-summary"');
  });

  it("keeps the existing selection, backfill and selected-badge affordances", () => {
    expect(stripSource).toContain("onSelect(candidate.id)");
    expect(stripSource).toContain("{t.backfillCandidate}");
    expect(stripSource).toContain("{t.useCandidate}");
    expect(stripSource).toContain("{t.selected}");
  });
});
