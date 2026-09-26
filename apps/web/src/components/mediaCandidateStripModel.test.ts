import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { partitionCandidates, shouldRenderCandidateStrip } from "./mediaCandidateStripModel";

/**
 * 候选条的分区与渲染门（设计 docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 分支表 6–8 行）。
 *
 * 源码 tripwire：`partitionCandidates` 与 `shouldRenderCandidateStrip` 是纯函数，直接调用即可
 * 覆盖；「组件只从 visible 集合渲染、保留回填与选中入口」只存在于 `MediaCandidateStrip.tsx`
 * 的 JSX 里，SSR 又要真实候选数据不好搭，所以读源码文本守：
 * 必须 import 两个决策函数、不再对原始数组直接 map（`sorted.map` 形态已删除）、
 * `visible.map` 恰好两处（主网格 + 音频分支）、失败汇总 testid、选择/回填/选中文案键仍在。
 * 来源：docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md（D-001～D-004）。
 * 对被扫描文件的要求：`MediaCandidateStrip.tsx` 的注释不得改变上述调用形态。
 */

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
    // 单个音频候选在别处没有主预览，所以候选条要留下。
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        failedCount: 0,
        isAudio: true,
        hasBackfillEntry: false,
      }),
    ).toBe(true);
    // 回填入口本身就是渲染理由。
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
