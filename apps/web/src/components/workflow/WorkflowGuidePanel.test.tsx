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
