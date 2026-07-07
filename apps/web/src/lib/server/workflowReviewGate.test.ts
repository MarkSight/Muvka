import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("workflow review gate contract", () => {
  it("centralizes review gate evaluation without treating generation tasks as approval", () => {
    const source = read("src/lib/server/workflowReviewGate.ts");
    expect(source).toContain("evaluateProjectWorkflowReviewGates");
    expect(source).toContain("assertProjectWorkflowReviewGates");
    expect(source).toContain("WorkflowReviewGateError");
    expect(source).toContain("workflow_review_gate_blocked");
    expect(source).toContain('task.relatedObject?.kind === "review_note"');
    expect(source).toContain('task.state === "succeeded"');
  });

  it("keeps the project workflow view carrying task evidence for review gates", () => {
    const source = read("src/lib/server/projectWorkflowView.ts");
    expect(source).toContain("tasks: WorkflowTaskRef[]");
    expect(source).toContain("tasks: taskRefs");
    expect(source).toContain("workflowReviewGateId");
  });
});
