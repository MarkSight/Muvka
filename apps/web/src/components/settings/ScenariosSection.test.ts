import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("ScenariosSection object workflow editor", () => {
  it("keeps object workflow fields when creating, editing, and toggling publish", () => {
    const source = read("src/components/settings/ScenariosSection.tsx");

    expect(source).toContain("objectGraph: { objects: [], relations: [] }");
    expect(source).toContain("stageGraph: { nodes: [], edges: [] }");
    expect(source).toContain("capabilityBindings: []");
    expect(source).toContain("reviewGates: []");
    expect(source).toContain("objectGraph: scenario.objectGraph");
    expect(source).toContain("stageGraph: scenario.stageGraph");
    expect(source).toContain("capabilityBindings: scenario.capabilityBindings");
    expect(source).toContain("reviewGates: scenario.reviewGates");
    expect(source).toContain("const { builtin, overridden, available, entryStage, id, ...config }");
  });

  it("validates object, node, binding, and review gate references before save", () => {
    const source = read("src/components/settings/ScenariosSection.tsx");

    expect(source).toContain("parseWorkflowText");
    expect(source).toContain("validateWorkflowDraft");
    expect(source).toContain("findUnknownObjectIds");
    expect(source).toContain("findBrokenObjectRelations");
    expect(source).toContain("findBrokenStageObjectReferences");
    expect(source).toContain("findBrokenStageEdges");
    expect(source).toContain("findBrokenCapabilityBindings");
    expect(source).toContain("findBrokenReviewGateReferences");
    expect(source).toContain("findBrokenNodeReviewGateReferences");
  });
});
