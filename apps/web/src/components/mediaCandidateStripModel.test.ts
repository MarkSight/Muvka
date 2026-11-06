import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  adoptCandidatesSequentially,
  approveCandidateGate,
  canManuallyApprove,
  canRefineCandidate,
  candidateGateLabelKey,
  candidateLineage,
  latestUnadoptedPerTarget,
  needsAdoption,
  partitionCandidates,
  pendingPreviewState,
  shouldRenderCandidateStrip,
  splitMissingKeyframeFailures,
} from "./mediaCandidateStripModel";

/**
 * 候选条的分区与渲染门（原分支表见 docs/designs/2026-08-31-制作批量下载与失败媒体隐藏.md 行 6～8，
 * 行 6～8 已被 docs/designs/2026-10-09-生成失败详情收敛到任务中心.md 修订）。
 *
 * 源码 tripwire：`partitionCandidates` 与 `shouldRenderCandidateStrip` 是纯函数，直接调用即可
 * 覆盖；「组件只从 visible 集合渲染、保留回填与选中入口」只存在于 `MediaCandidateStrip.tsx`
 * 的 JSX 里，SSR 又要真实候选数据不好搭，所以读源码文本守：
 * 必须 import 两个决策函数、不再对原始数组直接 map（`sorted.map` 形态已删除）、
 * `visible.map` 恰好两处（主网格 + 音频分支）、失败候选不得回到格子、
 * 生成失败详情（失败摘要行、失败重试、原因映射）不得回到候选条——失败原因只在任务中心呈现；
 * 选择/回填/选中文案键仍在。
 * 来源：docs/designs/2026-10-09-生成失败详情收敛到任务中心.md（D-002）。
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
  it("row 6 (amended): twelve failed takes produce zero tiles and no strip", () => {
    const all = Array.from({ length: 12 }, (_, i) =>
      candidate(`c${i}`, "failed", i, i === 3 ? "duration not valid for model" : ""),
    );
    const partition = partitionCandidates(all);
    expect(partition.visible).toEqual([]);
    // 失败详情收敛到任务中心：失败集合不再撑开候选条，也不再有摘要行可渲染。
    expect(
      shouldRenderCandidateStrip({
        visibleCount: partition.visible.length,
        isAudio: false,
        hasBackfillEntry: false,
      }),
    ).toBe(false);
  });

  it("row 7 (amended): one succeeded plus one failed — failure is dropped and does not open the strip", () => {
    const partition = partitionCandidates([
      candidate("ok", "succeeded", 2),
      candidate("bad", "failed", 1),
    ]);
    expect(partition.visible.map((c) => c.id)).toEqual(["ok"]);
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
      }),
    ).toBe(false);
    // 失败不再参与渲染判定，但可见候选自己的理由照常生效（未采用 → 开条给「采用」）。
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
        hasUnadopted: true,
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
  });

  it("keeps hiding a strip that would add nothing", () => {
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
      }),
    ).toBe(false);
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 0,
        isAudio: true,
        hasBackfillEntry: false,
      }),
    ).toBe(false);
    // 单个音频候选在别处没有主预览，所以候选条要留下。
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: true,
        hasBackfillEntry: false,
      }),
    ).toBe(true);
    // 回填入口本身就是渲染理由。
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 0,
        isAudio: false,
        hasBackfillEntry: true,
      }),
    ).toBe(true);
  });
});

describe("MediaCandidateStrip wiring (source tripwire)", () => {
  it("renders tiles from the visible set only", () => {
    // 两个决策函数仍从模型模块导入（导入列表随采用 / 门禁判据扩展为多行）。
    expect(stripSource).toContain("  partitionCandidates,");
    expect(stripSource).toContain("  shouldRenderCandidateStrip,");
    expect(stripSource).toContain('} from "./mediaCandidateStripModel"');
    expect(stripSource).not.toContain("sorted.map");
    expect(stripSource.match(/visible\.map\(\(candidate\) => \{/g)?.length).toBe(2);
    // 失败摘要行已移除（2026-10-09 生成失败详情收敛到任务中心 D-002）：失败原因只在任务中心呈现。
    expect(stripSource).not.toContain('data-testid="candidate-failure-summary"');
  });

  it("keeps the existing selection, backfill and selected-badge affordances", () => {
    expect(stripSource).toContain("onSelect(candidate.id)");
    expect(stripSource).toContain("{t.backfillCandidate}");
    // 「Use」改名为「采用」：按钮文案走 candidateAdopt，并带说明 title。
    expect(stripSource).toContain("{t.candidateAdopt}");
    expect(stripSource).toContain("t.candidateAdoptHint");
    expect(stripSource).toContain("{t.selected}");
  });
});

function row(
  id: string,
  over: Partial<{
    state: string;
    createdAt: number;
    selected: boolean;
    filePath: string | null;
    targetKind: string;
    targetId: string;
    gateStatus: string;
  }> = {},
) {
  return { id, state: "succeeded", createdAt: 1, filePath: `media/${id}.png`, ...over };
}

describe("adoption guidance (D-063)", () => {
  it("asks for an adoption when there is a usable candidate and none is selected", () => {
    expect(needsAdoption([row("a"), row("b")])).toBe(true);
  });

  it("stays quiet once one candidate is selected, or when nothing is usable yet", () => {
    expect(needsAdoption([row("a", { selected: true }), row("b")])).toBe(false);
    expect(needsAdoption([row("a", { state: "generating", filePath: null })])).toBe(false);
    expect(needsAdoption([])).toBe(false);
  });

  it("a lone unadopted candidate still opens the strip (the host preview shows only the adopted one)", () => {
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
        hasUnadopted: true,
      }),
    ).toBe(true);
  });
});

describe("batch adopt (D-063)", () => {
  it("picks the newest usable candidate of every target that has no adopted one", () => {
    const ids = latestUnadoptedPerTarget([
      row("a1", { targetKind: "storyboard", targetId: "s1", createdAt: 1 }),
      row("a2", { targetKind: "storyboard", targetId: "s1", createdAt: 5 }),
      row("b1", { targetKind: "storyboard", targetId: "s2", createdAt: 2, selected: true }),
      row("b2", { targetKind: "storyboard", targetId: "s2", createdAt: 9 }),
      row("c1", { targetKind: "storyboard", targetId: "s3", createdAt: 3, state: "failed" }),
      row("d1", { targetKind: "asset", targetId: "s1", createdAt: 4 }),
    ]);
    expect(ids).toEqual(["a2", "d1"]);
  });

  it("calls the existing select route one candidate at a time with confirmed:true", async () => {
    const calls: Array<[string, unknown]> = [];
    const request = async (
      path: string,
      init: { method: "POST"; json: Record<string, unknown> },
    ) => {
      calls.push([path, init.json]);
      if (path.includes("/bad/")) throw new Error("visual_gate_confirmation_required");
      return {};
    };
    const result = await adoptCandidatesSequentially(request, "p1", ["a", "bad", "c"]);
    expect(calls.map(([path]) => path)).toEqual([
      "/api/projects/p1/media-candidates/a/select",
      "/api/projects/p1/media-candidates/bad/select",
      "/api/projects/p1/media-candidates/c/select",
    ]);
    expect(calls[0]?.[1]).toMatchObject({ confirmed: true, actor: "user" });
    expect(calls[0]?.[1]).toHaveProperty("reason");
    expect(result.adopted).toEqual(["a", "c"]);
    expect(result.failed.map((f) => f.id)).toEqual(["bad"]);
  });
});

describe("manual keyframe approval (D-066)", () => {
  it("only offers the button for an adopted storyboard image whose gate is unavailable/unchecked", () => {
    const base = { selected: true, targetKind: "storyboard" };
    expect(canManuallyApprove(row("a", { ...base, gateStatus: "unavailable" }))).toBe(true);
    expect(canManuallyApprove(row("a", { ...base, gateStatus: "unchecked" }))).toBe(true);
    expect(canManuallyApprove(row("a", { ...base, gateStatus: "pass" }))).toBe(false);
    expect(canManuallyApprove(row("a", { ...base, gateStatus: "manual" }))).toBe(false);
    expect(canManuallyApprove(row("a", { ...base }))).toBe(false);
    expect(
      canManuallyApprove(row("a", { ...base, gateStatus: "unchecked", selected: false })),
    ).toBe(false);
    expect(
      canManuallyApprove(
        row("a", { selected: true, targetKind: "asset", gateStatus: "unchecked" }),
      ),
    ).toBe(false);
    expect(
      canManuallyApprove(row("a", { ...base, gateStatus: "unchecked", state: "failed" })),
    ).toBe(false);
  });

  it("posts approve with a reason to the gate-decision route", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    await approveCandidateGate(
      async (path, init) => {
        calls.push([path, init.json]);
        return {};
      },
      "p1",
      "cand_1",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toBe("/api/projects/p1/media-candidates/cand_1/gate-decision");
    expect(calls[0]?.[1]).toMatchObject({ decision: "approve" });
    expect(String(calls[0]?.[1].reason).length).toBeGreaterThan(0);
  });

  it("labels the gate state as passed / manually approved / unchecked", () => {
    expect(candidateGateLabelKey("pass")).toBe("candidateGatePass");
    expect(candidateGateLabelKey("manual")).toBe("candidateGateManual");
    expect(candidateGateLabelKey("unavailable")).toBe("candidateGateUnchecked");
    expect(candidateGateLabelKey("unchecked")).toBe("candidateGateUnchecked");
    expect(candidateGateLabelKey(undefined)).toBeNull();
  });
});

describe("strip wiring for adoption, batch adopt and manual approval (source tripwire)", () => {
  it("shows the adoption guidance, the batch button and the gated approve button", () => {
    expect(stripSource).toContain("needsAdoption(");
    expect(stripSource).toContain("t.candidateAdoptGuide");
    expect(stripSource).toContain("latestUnadoptedPerTarget(");
    expect(stripSource).toContain("adoptCandidatesSequentially(");
    expect(stripSource).toContain("t.candidateAdoptAllLatest");
    expect(stripSource).toContain("canManuallyApprove(");
    expect(stripSource).toContain("approveCandidateGate(");
    expect(stripSource).toContain("t.candidateApproveKeyframe");
  });

  it("D-002 (amended): no failure summary, no failure retry wiring and no reason mapping in the strip", () => {
    expect(stripSource).not.toContain("onRetryFailed");
    expect(stripSource).not.toContain("failureMessage(");
    expect(stripSource).not.toContain("t.candidatesFailed");
  });
});

describe("F-105: manual approval entry stays reachable for a lone adopted candidate", () => {
  it("opens the strip for a single adopted candidate whose gate is unchecked", () => {
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
        hasApprovable: true,
      }),
    ).toBe(true);
  });

  it("keeps hiding the strip for a lone adopted candidate whose gate already passed", () => {
    expect(
      shouldRenderCandidateStrip({
        visibleCount: 1,
        isAudio: false,
        hasBackfillEntry: false,
        hasApprovable: false,
      }),
    ).toBe(false);
  });

  it("derives the flag from canManuallyApprove on the visible candidates", () => {
    const adopted = {
      id: "a",
      state: "succeeded",
      filePath: "x.png",
      selected: true,
      targetKind: "storyboard",
    };
    expect(canManuallyApprove({ ...adopted, gateStatus: "unchecked" })).toBe(true);
    expect(canManuallyApprove({ ...adopted, gateStatus: "pass" })).toBe(false);
    expect(stripSource).toContain("hasApprovable");
  });
});

describe("D-109: tracks missing an approved keyframe get one actionable notice", () => {
  it("splits reference_capacity_insufficient failures out of the generic failure list", () => {
    const result = splitMissingKeyframeFailures([
      { targetId: "trk_1", code: "reference_capacity_insufficient" },
      { id: "trk_2", error: "reference_capacity_insufficient" },
      { targetId: "trk_3", code: "model_not_configured" },
    ]);
    expect(result.missingKeyframeTrackIds).toEqual(["trk_1", "trk_2"]);
    expect(result.otherFailures).toEqual([{ targetId: "trk_3", code: "model_not_configured" }]);
  });

  it("is a no-op when nothing is missing a keyframe", () => {
    const failures = [{ targetId: "trk_9", code: "timeout" }];
    expect(splitMissingKeyframeFailures(failures)).toEqual({
      missingKeyframeTrackIds: [],
      otherFailures: failures,
    });
  });

  it("wires the notice and the jump to the storyboard table in the tracks panel", () => {
    const page = readFileSync(
      fileURLToPath(new URL("../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    expect(page).toContain("splitMissingKeyframeFailures(");
    expect(page).toContain("t.trackMissingApprovedKeyframe");
    expect(page).toContain("onGoToStoryboardTable");
  });
});

describe("精修入口与血缘角标", () => {
  it("只有成功且有文件的图片候选给精修入口", () => {
    expect(canRefineCandidate({ state: "succeeded", filePath: "a.png" }, "image")).toBe(true);
    expect(canRefineCandidate({ state: "succeeded", filePath: null }, "image")).toBe(false);
    expect(canRefineCandidate({ state: "generating", filePath: "a.png" }, "image")).toBe(false);
    expect(canRefineCandidate({ state: "succeeded", filePath: "a.mp4" }, "video")).toBe(false);
    expect(canRefineCandidate({ state: "succeeded", filePath: "a.wav" }, "audio")).toBe(false);
  });

  it("血缘角标取自 derivation：文案键沿用 refineLineage_<kind>，来源存在与否单独给出", () => {
    expect(
      candidateLineage({
        kind: "inpaint",
        sources: [
          { role: "mask", sourceCandidateId: null, sourceExists: false },
          { role: "base", sourceCandidateId: "c0", sourceExists: true },
        ],
      }),
    ).toEqual({ labelKey: "refineLineage_inpaint", parentCandidateId: "c0", parentExists: true });
    expect(
      candidateLineage({
        kind: "grid_split",
        sources: [{ role: "base", sourceCandidateId: "c9", sourceExists: false }],
      }),
    ).toEqual({
      labelKey: "refineLineage_grid_split",
      parentCandidateId: "c9",
      parentExists: false,
    });
  });

  it("没有 derivation 或音频衍生方式时不给角标", () => {
    expect(candidateLineage(undefined)).toBeNull();
    expect(candidateLineage({ kind: "audio_trim", sources: [] })).toBeNull();
  });

  it("进行中占位的预览状态：排队与运行中各自对应既有占位态", () => {
    expect(pendingPreviewState("queued")).toBe("queued");
    expect(pendingPreviewState("running")).toBe("generating");
  });
});

describe("MediaCandidateStrip 精修接线（源码 tripwire）", () => {
  it("接入精修对话框、进行中投影与血缘角标，且不新增对任务列表的网络请求", () => {
    expect(stripSource).toContain("ImageRefineDialog");
    expect(stripSource).toContain("selectPendingRefinements(");
    expect(stripSource).toContain("candidateLineage(");
    expect(stripSource).toContain("canRefineCandidate(");
    expect(stripSource).toContain("t.refineAction");
    expect(stripSource).toContain("t.refineParentDeleted");
    expect(stripSource).toContain("t.refinePending");
    // 任务列表只读共享缓存（skipToken），不为候选条再发一次请求。
    expect(stripSource).toContain("skipToken");
    expect(stripSource).not.toContain("useTaskQueue");
  });
});
