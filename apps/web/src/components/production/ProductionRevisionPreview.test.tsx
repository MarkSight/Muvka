import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { PlanPatch } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { describeOp } from "./ProductionRevisionPreview";

/**
 * I-05 — ProductionRevisionPreview component tests.
 *
 * This repo has no @testing-library/react or jsdom environment (see
 * ConfirmDialog.test.tsx / InfiniteCanvasWaterfall.test.ts for the same
 * convention), so the component itself cannot be mounted here. Instead:
 *  - the op → human description mapping (describeOp) is executed directly;
 *  - the rendering contract (summary, budget block, apply/cancel wiring,
 *    plan identity fallback) is verified as source tripwires.
 */

type PatchOp = PlanPatch["ops"][number];

// describeOp only reads the discriminant and the upsert/remove array
// lengths, so minimal literals are enough to drive every branch.
function op(raw: unknown): PatchOp {
  return raw as PatchOp;
}

describe("ProductionRevisionPreview", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./ProductionRevisionPreview.tsx", import.meta.url)),
    "utf8",
  );

  describe("describeOp", () => {
    it("describes every structured patch op type", () => {
      expect(describeOp(op({ op: "set_brief" }))).toBe("更新项目简介");
      expect(describeOp(op({ op: "set_story" }))).toBe("更新故事结构");
      expect(describeOp(op({ op: "upsert_facts", facts: [{}, {}, {}] }))).toBe("更新 3 项事实");
      expect(describeOp(op({ op: "remove_facts", ids: ["f1"] }))).toBe("移除 1 项事实");
      expect(describeOp(op({ op: "upsert_anchors", anchors: [{}, {}] }))).toBe("更新 2 个锚点");
      expect(describeOp(op({ op: "remove_anchors", ids: ["a1"] }))).toBe("移除 1 个锚点");
      expect(describeOp(op({ op: "upsert_shots", shots: [{}, {}, {}, {}] }))).toBe("更新 4 个镜头");
      expect(describeOp(op({ op: "remove_shots", ids: ["s1", "s2"] }))).toBe("移除 2 个镜头");
      expect(describeOp(op({ op: "upsert_groups", groups: [{}] }))).toBe("更新 1 个生成组");
      expect(describeOp(op({ op: "remove_groups", ids: ["g1"] }))).toBe("移除 1 个生成组");
      expect(describeOp(op({ op: "upsert_deliverables", deliverables: [{}] }))).toBe(
        "更新 1 个交付物",
      );
      expect(describeOp(op({ op: "remove_deliverables", ids: ["d1", "d2", "d3"] }))).toBe(
        "移除 3 个交付物",
      );
    });

    it("falls back to 未知操作 for an unrecognized op", () => {
      expect(describeOp(op({ op: "future_op" }))).toBe("未知操作");
    });
  });

  it("renders the patch summary only when present", () => {
    expect(source).toContain("{patch.summary && <p");
    expect(source).toContain("{patch.summary}");
  });

  it("shows the op count and falls back to patch identity fields", () => {
    expect(source).toContain("{descriptions.length} 项操作");
    expect(source).toContain("currentPlan.id ?? patch.planId");
    expect(source).toContain("currentPlan.revision ?? patch.baseRevision");
  });

  it("renders the budget block only when budgetView is provided", () => {
    expect(source).toContain("{budgetView && (");
    expect(source).toContain("可用 {budgetView.available} / 已预留 {budgetView.reserved}");
    expect(source).toContain("未知（无法精确估算）");
    expect(source).toContain("budgetView.estimatedCost !== undefined");
    expect(source).toContain("预估 {budgetView.estimatedCost}");
  });

  it("wires apply and cancel buttons to the callbacks", () => {
    expect(source).toContain("onClick={onApply}");
    expect(source).toContain("onClick={onCancel}");
    expect(source).toContain("应用变更");
    expect(source).toContain("取消");
  });
});
