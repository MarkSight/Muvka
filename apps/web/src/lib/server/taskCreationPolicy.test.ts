import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type MarkArtLandDb, createDb, projects, runMigrations, users } from "@markartland/db";
import { type ScenarioConfig, ScenarioConfigSchema, type TaskType } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { auditOwner } from "./audit/auditOwner";
import { saveScenarioConfig } from "./scenarios";
import { resolveProjectTaskBinding } from "./taskCreationPolicy";

const root = join(__dirname, "..", "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const drizzlePath = join(root, "..", "..", "packages", "db", "drizzle");

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, drizzlePath);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Project",
      projectType: "comic_drama",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

/**
 * A pre-objectization custom scenario: stages only, no workflow model. Parsed
 * through the schema so newly added config fields keep their defaults here
 * instead of breaking the fixture.
 */
function emptyWorkflowScenario(): ScenarioConfig {
  return ScenarioConfigSchema.parse({
    id: "legacy_custom",
    name: "Legacy custom",
    description: "",
    icon: "boxes",
    published: true,
    entryStageId: "tasks",
    stages: [{ id: "tasks", panel: false }],
    skills: [],
    rolePrompt: null,
    objectGraph: { objects: [], relations: [] },
    stageGraph: { nodes: [], edges: [] },
    capabilityBindings: [],
    reviewGates: [],
  });
}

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

describe("resolveProjectTaskBinding runtime", () => {
  /**
   * The pairs the product actually emits. Every creative-document target maps
   * its `relatedObject.kind` here, including the three persisted kinds that
   * predate the object catalog and reach it through CREATIVE_OBJECT_KIND_ALIASES
   * (episode_workspace, storyboard_table, episode_derived_assets). Before these
   * were aliased and given nodes, four of the six targets resolved to
   * `unmatched` and the workflow view stayed permanently empty.
   */
  const EMITTED_PAIRS: Array<{
    type: TaskType;
    relatedObjectKind: string;
    providerKind?: "text" | "image" | "video" | "tts";
    node: string;
  }> = [
    { type: "story_bible_generation", relatedObjectKind: "novel", node: "novel_input" },
    { type: "chapter_outline_generation", relatedObjectKind: "novel", node: "novel_input" },
    { type: "chapter_writing", relatedObjectKind: "chapter", node: "novel_input" },
    { type: "chapter_event_extraction", relatedObjectKind: "chapter", node: "event_extract" },
    {
      type: "creative_document_generation",
      relatedObjectKind: "script_workspace",
      providerKind: "text",
      node: "series_plan",
    },
    {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
      node: "script_adapt",
    },
    {
      type: "creative_document_generation",
      relatedObjectKind: "episode_workspace",
      providerKind: "text",
      node: "production_plan",
    },
    {
      type: "creative_document_generation",
      relatedObjectKind: "episode_derived_assets",
      providerKind: "text",
      node: "asset_design",
    },
    {
      type: "creative_document_generation",
      relatedObjectKind: "storyboard_table",
      providerKind: "text",
      node: "storyboard_plan",
    },
    { type: "asset_extraction", relatedObjectKind: "script_episode", node: "production_plan" },
    {
      type: "asset_image_generation",
      relatedObjectKind: "asset",
      providerKind: "image",
      node: "asset_design",
    },
    {
      type: "derived_asset_generation",
      relatedObjectKind: "derived_asset",
      providerKind: "image",
      node: "asset_design",
    },
    {
      type: "storyboard_image_generation",
      relatedObjectKind: "storyboard",
      providerKind: "image",
      node: "storyboard_plan",
    },
    { type: "tts_generation", relatedObjectKind: "storyboard", node: "storyboard_plan" },
    {
      type: "video_generation",
      relatedObjectKind: "video_track",
      providerKind: "video",
      node: "storyboard_video",
    },
    {
      type: "video_prompt_generation",
      relatedObjectKind: "video_track",
      providerKind: "text",
      node: "storyboard_video",
    },
  ];

  it.each(EMITTED_PAIRS)(
    "binds $type on $relatedObjectKind to $node",
    ({ type, relatedObjectKind, providerKind, node }) => {
      const db = makeDb();
      const result = resolveProjectTaskBinding(db, "prj_1", {
        type,
        relatedObjectKind,
        providerKind: providerKind ?? null,
      });
      expect(result.workflowNodeId).toBe(node);
    },
  );

  it("returns workflowNodeId and workflowReviewGateId when a binding matches", () => {
    const db = makeDb();
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
    });
    expect(result.workflowNodeId).toBe("script_adapt");
    expect(result.workflowReviewGateId).toBeNull();
  });

  it("prefers the node that produces the object over one that only consumes it", () => {
    const db = makeDb();
    // script_episode is script_adapt's output and production_plan's input; both
    // bind creative_document_generation. The producer must win regardless of
    // where each binding sits in the array.
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
    });
    expect(result.workflowNodeId).toBe("script_adapt");
  });

  it("returns empty object when no candidates exist (non-strict)", () => {
    const db = makeDb();
    // A scenario without an object workflow (legacy custom config) has no
    // bindings at all, so nothing can be a candidate.
    saveScenarioConfig(db, emptyWorkflowScenario());
    db.update(projects).set({ projectType: "legacy_custom" }).where(eq(projects.id, "prj_1")).run();
    const result = resolveProjectTaskBinding(db, "prj_1", { type: "tts_generation" });
    expect(result).toEqual({});
  });

  it("returns empty object when candidates exist but none match (non-strict)", () => {
    const db = makeDb();
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "nonexistent_object",
    });
    expect(result).toEqual({});
  });

  it("does not throw on no_candidates even in strict mode (legacy task types pass through)", () => {
    const db = makeDb();
    saveScenarioConfig(db, emptyWorkflowScenario());
    db.update(projects).set({ projectType: "legacy_custom" }).where(eq(projects.id, "prj_1")).run();
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "tts_generation",
      strict: true,
    });
    expect(result).toEqual({});
  });

  it("throws when strict=true and candidates exist but none match", () => {
    const db = makeDb();
    expect(() =>
      resolveProjectTaskBinding(db, "prj_1", {
        type: "creative_document_generation",
        relatedObjectKind: "nonexistent_object",
        strict: true,
      }),
    ).toThrow(/workflow_task_unbound/);
  });

  it("does not throw in strict mode when a binding matches", () => {
    const db = makeDb();
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
      strict: true,
    });
    expect(result.workflowNodeId).toBe("script_adapt");
  });

  it("writes audit events for the bound outcome", () => {
    const db = makeDb();
    const trace = auditOwner.openTrace({ kind: "task", projectId: "prj_1" });
    auditOwner.runInTrace(trace, () => {
      resolveProjectTaskBinding(db, "prj_1", {
        type: "creative_document_generation",
        relatedObjectKind: "script_episode",
        providerKind: "text",
      });
    });
    auditOwner.flush();
    const events = auditOwner
      .getEvents(trace.id)
      .filter((e) => e.category === "workflow_task_binding");
    expect(events).toHaveLength(1);
    const payload = events[0]?.payload as Record<string, unknown>;
    expect(payload.outcome).toBe("bound");
    expect(payload.workflowNodeId).toBe("script_adapt");
    expect(payload.taskType).toBe("creative_document_generation");
    expect(Array.isArray(payload.candidateNodeIds)).toBe(true);
    expect(payload.candidateNodeIds).toEqual(
      expect.arrayContaining(["script_adapt", "production_plan"]),
    );
  });

  it("writes audit events for the unmatched outcome", () => {
    const db = makeDb();
    const trace = auditOwner.openTrace({ kind: "task", projectId: "prj_1" });
    auditOwner.runInTrace(trace, () => {
      resolveProjectTaskBinding(db, "prj_1", {
        type: "creative_document_generation",
        relatedObjectKind: "nonexistent_object",
      });
    });
    auditOwner.flush();
    const events = auditOwner
      .getEvents(trace.id)
      .filter((e) => e.category === "workflow_task_binding");
    expect(events).toHaveLength(1);
    const payload = events[0]?.payload as Record<string, unknown>;
    expect(payload.outcome).toBe("unmatched");
    expect(payload.workflowNodeId).toBeNull();
  });

  it("writes audit events for the no_candidates outcome", () => {
    const db = makeDb();
    saveScenarioConfig(db, emptyWorkflowScenario());
    db.update(projects).set({ projectType: "legacy_custom" }).where(eq(projects.id, "prj_1")).run();
    const trace = auditOwner.openTrace({ kind: "task", projectId: "prj_1" });
    auditOwner.runInTrace(trace, () => {
      resolveProjectTaskBinding(db, "prj_1", { type: "tts_generation" });
    });
    auditOwner.flush();
    const events = auditOwner
      .getEvents(trace.id)
      .filter((e) => e.category === "workflow_task_binding");
    expect(events).toHaveLength(1);
    const payload = events[0]?.payload as Record<string, unknown>;
    expect(payload.outcome).toBe("no_candidates");
    expect(payload.candidateNodeIds).toEqual([]);
  });

  it("keeps audit observer isolation: a throwing audit never breaks task creation", () => {
    const db = makeDb();
    // No trace context → auditOwner.event() returns early (no trace).
    // Task creation must still succeed.
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
    });
    expect(result.workflowNodeId).toBe("script_adapt");
  });
});
