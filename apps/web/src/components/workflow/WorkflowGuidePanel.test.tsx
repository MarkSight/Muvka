/**
 * 工作流待办面板与续接横幅的接线 tripwire：待办渲染七类确定性分类、失败时保留不可用态，
 * 续接横幅是增量挂载的，且锚点目标被删除时有回退。
 *
 * 为什么用源码断言而不是运行时断言：七类枚举与 schema 已有运行时断言兜住，源码断言补的是
 * 「组件确实读了这些状态」——`todo.isError`、`workflowTodoUnavailable`、`suppressedCount`、
 * `anchorTargetExists === false`、`clearAnchor` 这些分支被删掉时，运行时用例仍会通过。
 *
 * 守护的契约与来源：docs/designs/2026-08-12-工作流引导与续接定位.md（待办扫描只读、确定性、
 * 无模型推断；续接锚点失联或目标已删时降级）。
 */
import { readFileSync } from "node:fs";
import { WORKFLOW_TODO_KINDS, WorkflowTodoResultSchema } from "@markartland/shared";
import { describe, expect, it } from "vitest";

describe("workflow guide panel contracts", () => {
  it("renders the seven deterministic categories and preserves unavailable state", () => {
    const source = readFileSync(new URL("./WorkflowTodoPanel.tsx", import.meta.url), "utf8");
    expect(WORKFLOW_TODO_KINDS).toHaveLength(7);
    expect(
      WorkflowTodoResultSchema.parse({
        kinds: WORKFLOW_TODO_KINDS.map((kind) => ({ kind, count: 0, sample: [] })),
      }).kinds,
    ).toHaveLength(7);
    expect(source).toContain("todo.isError");
    expect(source).toContain("workflowTodoUnavailable");
    expect(source).toContain("suppressedCount");
  });

  it("keeps the continuation banner additive and provides a deleted-target fallback", () => {
    const source = readFileSync(new URL("./ContinueBanner.tsx", import.meta.url), "utf8");
    expect(source).toContain("anchorTargetExists === false");
    expect(source).toContain("entryStageId");
    expect(source).toContain("clearAnchor");
  });
});
