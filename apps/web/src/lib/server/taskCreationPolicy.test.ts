import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

describe("task creation policy", () => {
  it("keeps the shared task entrypoint guard as the only local gate", () => {
    const source = read("src/lib/server/taskCreationPolicy.ts");
    expect(source).toContain("assertTaskCreatable({ type, entrypoint })");
    expect(source).toContain("policy.error.code");
    expect(source).toContain("Task ${type} cannot be created from ${entrypoint}");
  });

  it("does not duplicate task policy enums in the web server owner", () => {
    const source = read("src/lib/server/taskCreationPolicy.ts");
    expect(source).not.toContain("disabled_task_type");
    expect(source).not.toContain("legacy_task_type");
    expect(source).not.toContain("wrong_entrypoint");
  });

  it("keeps web task creation owners wired to the shared entrypoint guard", () => {
    const owners = [
      "src/lib/server/agent.ts",
      "src/lib/server/creativeDocumentTasks.ts",
      "src/lib/server/novelTasks.ts",
      "src/lib/server/promptGeneration.ts",
      "src/lib/server/workers.ts",
      "src/app/api/projects/[projectId]/assets/generate/route.ts",
      "src/app/api/projects/[projectId]/tracks/generate/route.ts",
      "src/app/api/projects/[projectId]/episodes/[episodeId]/extract/route.ts",
      "src/app/api/projects/[projectId]/canvas/edit/route.ts",
      "src/app/api/projects/[projectId]/storyboards/tts/route.ts",
      "src/app/api/projects/[projectId]/chapters/extract/route.ts",
      "src/app/api/projects/[projectId]/storyboards/generate/route.ts",
    ];

    for (const owner of owners) {
      const source = read(owner);
      expect(source, owner).toContain("createOrReuseActive");
      expect(source, owner).toMatch(/assertTask(Creatable|Entrypoint)/);
    }
  });

  it("resolves scenario workflow task bindings through the shared object model", () => {
    const source = read("src/lib/server/taskCreationPolicy.ts");
    expect(source).toContain("resolveProjectTaskBinding");
    expect(source).toContain("resolveProjectScenario");
    expect(source).toContain("workflowTaskBindingCandidates");
    expect(source).toContain("resolveWorkflowTaskBinding");
    expect(source).toContain("workflow_task_unbound");
    expect(source).toContain("strict?: boolean");
  });

  it("emits non-blocking audit diagnostics for workflow binding decisions", () => {
    const policy = read("src/lib/server/taskCreationPolicy.ts");
    const audit = read("src/lib/server/audit/auditOwner.ts");
    expect(policy).toContain("traceWorkflowTaskBinding");
    expect(policy).toContain('"workflow_task_binding"');
    expect(policy).toContain("candidateNodeIds");
    expect(policy).toContain("Observer isolation");
    expect(audit).toContain('"workflow_task_binding"');
  });

  it("writes workflow binding metadata from primary task creation owners", () => {
    const owners = [
      "src/lib/server/agent.ts",
      "src/lib/server/creativeDocumentTasks.ts",
      "src/app/api/projects/[projectId]/tracks/generate/route.ts",
    ];

    for (const owner of owners) {
      const source = read(owner);
      expect(source, owner).toContain("resolveProjectTaskBinding");
      expect(source, owner).toContain("workflowBinding");
    }
  });
});
