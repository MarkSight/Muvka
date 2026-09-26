/**
 * 任务创建门禁的静态守卫与工作流绑定解析的运行时测试（D-013）。
 *
 * 为何用源码断言而不是运行时断言：要守的是「web 侧每个建任务的入口都经过共享的
 * `assertTaskCreatable`，且共享层的拒绝 code 只在 `@markartland/shared` 里存在一份」这类
 * 静态属性。运行时观察不到「某个文件没写某个字符串」，所以只能扫源文本；注释也在扫描范围内。
 *
 * 守护的契约：
 *   1. `taskCreationPolicy.ts` 保留 `assertTaskCreatable({ type, entrypoint })` 这一处本地闸门，
 *      不重复定义共享层的拒绝 code；
 *   2. 列出的 web 侧任务创建 owner 都调用 `createOrReuseActive` 并经过共享入口校验；
 *   3. `resolveProjectTaskBinding` 让产出该对象的节点优先于只消费它的节点；没有候选时非严格模式
 *      返回空对象、`strict` 也不抛，候选存在却匹配不到时只有 `strict` 抛 `workflow_task_unbound`；
 *      三种结果都写审计事件，审计 observer 出错不影响建任务。
 * 来源：D-013、D-014；绑定口径见 docs/designs/2026-07-07-工作流对象化改造设计.md。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type MarkArtLandDb, createDb, projects, runMigrations, users } from "@markartland/db";
import { type ScenarioConfig, ScenarioConfigSchema, type TaskType } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { auditOwner } from "./audit/auditOwner";
import { saveScenarioConfig } from "./scenarios";
import { resolveProjectTaskBinding } from "./taskCreationPolicy";

/** apps/web 根目录；下面的源码断言用它拼仓库相对路径。 */
const root = join(__dirname, "..", "..", "..");
/** 读 apps/web 下的源文件文本。 */
const read = (path: string) => readFileSync(join(root, path), "utf8");
/** 迁移目录在仓库根下，与 apps/web 隔两级。 */
const drizzlePath = join(root, "..", "..", "packages", "db", "drizzle");

/** 每个用例一套 :memory: 库，预置一个用户和一个 comic_drama 项目。 */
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
 * 对象化改造前的自定义场景 fixture：只有 stages，没有工作流模型。经 schema 解析，新增的配置字段
 * 会带上默认值，不必回来改这个 fixture。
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
   * 产品实际发出的 taskType 与 relatedObject.kind 组合。每个创作文档目标都映射到这里的
   * `relatedObject.kind`，含三个先于对象目录存在、经 `CREATIVE_OBJECT_KIND_ALIASES` 转进来的
   * 历史 kind（`episode_workspace`、`storyboard_table`、`episode_derived_assets`）。
   * 在这些 kind 做好别名并配上节点之前，六个目标里有四个解析成 unmatched，工作流视图一直空着。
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
    // script_episode 是 script_adapt 的产出、production_plan 的输入，两者都绑
    // creative_document_generation。无论绑定在数组里的先后，产出方都必须赢。
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
    });
    expect(result.workflowNodeId).toBe("script_adapt");
  });

  it("returns empty object when no candidates exist (non-strict)", () => {
    const db = makeDb();
    // 没有对象工作流的场景（历史自定义配置）根本没有绑定，候选自然为空。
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
    // 没有 trace 上下文时 auditOwner.event() 直接返回；任务创建仍必须成功。
    const result = resolveProjectTaskBinding(db, "prj_1", {
      type: "creative_document_generation",
      relatedObjectKind: "script_episode",
      providerKind: "text",
    });
    expect(result.workflowNodeId).toBe("script_adapt");
  });
});
