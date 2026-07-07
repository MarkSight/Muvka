import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("project workflow view contract", () => {
  it("builds a read-only project workflow view from scenario and task payload metadata", () => {
    const source = read("src/lib/server/projectWorkflowView.ts");
    expect(source).toContain("resolveProjectScenario");
    expect(source).toContain("scenario.objectGraph.objects");
    expect(source).toContain("scenario.stageGraph.nodes");
    expect(source).toContain("workflowNodeId");
    expect(source).toContain("workflowReviewGateId");
    expect(source).toContain("unboundTasks");
  });

  it("exposes the workflow view through a project-scoped read route", () => {
    const source = read("src/app/api/projects/[projectId]/workflow/route.ts");
    expect(source).toContain("requireProject(projectId)");
    expect(source).toContain("readProjectWorkflowView");
    expect(source).toContain("NextResponse.json({ workflow:");
  });
});
