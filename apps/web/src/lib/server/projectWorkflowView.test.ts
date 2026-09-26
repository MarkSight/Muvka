/**
 * `projectWorkflowView` 的契约守卫：聚合逻辑用运行时断言，两处接线用源码文本断言。
 *
 * 为何保留源码断言：`read_project_workflow_view` 路由的鉴权（`requireProject`）与响应形状需要
 * Next 的请求上下文，单测不启 Next 运行时；视图模块用哪个 scenario 解析器、暴露哪些字段是评审
 * 锁定的接线，源码断言最直接。聚合分支其余全部跑真实内存库。
 * 被扫描文件（改它们注释前先读本文件）：`src/lib/server/projectWorkflowView.ts` 与
 * `src/app/api/projects/[projectId]/workflow/route.ts`，断言要求出现 `resolveProjectScenario`、
 * `scenario.objectGraph.objects`、`workflowNodeId`、`requireProject(projectId)`、
 * `readProjectWorkflowView` 和 `NextResponse.json({ workflow:` 片段。
 * 守护的契约：对象实例按 `relatedObject.kind` 聚合、节点按 `workflowNodeId` 分组并统计状态分布；
 * `unboundTasks` 只收 objectGraph 内、但 `workflowNodeId` 缺失或指向不存在节点的任务；未知
 * `projectType` 回落 `comic_drama`。
 * 来源：`docs/fixlog/20260708-最近三天提交测试覆盖审查与补全.md`（原测试全是字符串存在性检查，
 * 核心分支无运行时覆盖；修复后保留 2 条字符串契约加 7 条运行时用例）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type MarkArtLandDb,
  createDb,
  projects,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import { readProjectWorkflowView } from "./projectWorkflowView";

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

function insertTask(
  db: MarkArtLandDb,
  override: Partial<{
    id: string;
    type: string;
    state: string;
    relatedObject: { kind: string; id: string } | null;
    payload: Record<string, unknown>;
    createdAt: number;
  }>,
): void {
  db.insert(tasks)
    .values({
      id: "tsk_x",
      projectId: "prj_1",
      type: "creative_document_generation",
      state: "pending",
      relatedObject: null,
      payload: {},
      createdAt: 1,
      ...override,
    })
    .run();
}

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

describe("readProjectWorkflowView runtime", () => {
  it("resolves the project scenario from projectType and returns the builtin comic_drama object graph", () => {
    const db = makeDb();
    const view = readProjectWorkflowView(db, "prj_1");
    expect(view.scenarioId).toBe("comic_drama");
    expect(view.objectGraph.objects).toContain("novel");
    expect(view.objectGraph.objects).toContain("video_track");
    expect(view.stageGraph.nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining([
        "novel_input",
        "event_extract",
        "script_adapt",
        "production_plan",
        "storyboard_video",
        "delivery_review",
      ]),
    );
    expect(view.reviewGates.map((g) => g.id)).toContain("comic_delivery_review");
  });

  it("aggregates object instances by relatedObject.kind and groups task ids per instance id", () => {
    const db = makeDb();
    insertTask(db, {
      id: "tsk_1",
      relatedObject: { kind: "novel", id: "nov_1" },
      payload: { workflowNodeId: "novel_input" },
    });
    insertTask(db, {
      id: "tsk_2",
      relatedObject: { kind: "novel", id: "nov_1" },
      payload: { workflowNodeId: "novel_input" },
    });
    insertTask(db, {
      id: "tsk_3",
      relatedObject: { kind: "novel", id: "nov_2" },
      payload: { workflowNodeId: "novel_input" },
    });

    const view = readProjectWorkflowView(db, "prj_1");
    const novel = view.objects.find((o) => o.id === "novel");
    expect(novel?.taskCount).toBe(3);
    const nov1 = novel?.instanceRefs.find((r) => r.id === "nov_1");
    expect(nov1?.taskIds).toEqual(["tsk_1", "tsk_2"]);
    const nov2 = novel?.instanceRefs.find((r) => r.id === "nov_2");
    expect(nov2?.taskIds).toEqual(["tsk_3"]);
  });

  it("groups node tasks by workflowNodeId and counts state distribution", () => {
    const db = makeDb();
    insertTask(db, {
      id: "tsk_1",
      state: "succeeded",
      relatedObject: { kind: "chapter", id: "ch_1" },
      payload: { workflowNodeId: "event_extract" },
    });
    insertTask(db, {
      id: "tsk_2",
      state: "pending",
      relatedObject: { kind: "chapter", id: "ch_2" },
      payload: { workflowNodeId: "event_extract" },
    });
    insertTask(db, {
      id: "tsk_3",
      state: "succeeded",
      relatedObject: { kind: "chapter", id: "ch_3" },
      payload: { workflowNodeId: "event_extract" },
    });

    const view = readProjectWorkflowView(db, "prj_1");
    const node = view.nodes.find((n) => n.id === "event_extract");
    expect(node?.taskIds).toEqual(["tsk_1", "tsk_2", "tsk_3"]);
    expect(node?.taskCountsByState).toEqual({ succeeded: 2, pending: 1 });
  });

  it("extracts workflowNodeId and workflowReviewGateId from payload, falling back to null for non-string values", () => {
    const db = makeDb();
    insertTask(db, {
      id: "tsk_1",
      payload: { workflowNodeId: "novel_input", workflowReviewGateId: "comic_delivery_review" },
    });
    insertTask(db, {
      id: "tsk_2",
      payload: { workflowNodeId: 42, workflowReviewGateId: { x: 1 } },
    });
    insertTask(db, { id: "tsk_3", payload: {} });

    const view = readProjectWorkflowView(db, "prj_1");
    const t1 = view.tasks.find((t) => t.id === "tsk_1");
    const t2 = view.tasks.find((t) => t.id === "tsk_2");
    const t3 = view.tasks.find((t) => t.id === "tsk_3");
    expect(t1?.workflowNodeId).toBe("novel_input");
    expect(t1?.workflowReviewGateId).toBe("comic_delivery_review");
    expect(t2?.workflowNodeId).toBeNull();
    expect(t2?.workflowReviewGateId).toBeNull();
    expect(t3?.workflowNodeId).toBeNull();
    expect(t3?.workflowReviewGateId).toBeNull();
  });

  it("lists unboundTasks: tasks with relatedObject in objectGraph but no valid workflowNodeId", () => {
    const db = makeDb();
    // 有 workflowNodeId 的绑定任务，不应出现在 unboundTasks
    insertTask(db, {
      id: "tsk_bound",
      relatedObject: { kind: "novel", id: "nov_1" },
      payload: { workflowNodeId: "novel_input" },
    });
    // novel 在 objectGraph 内但没有 workflowNodeId，应进 unboundTasks
    insertTask(db, {
      id: "tsk_unbound",
      relatedObject: { kind: "novel", id: "nov_2" },
      payload: {},
    });
    // 对象 kind 不在 objectGraph 里，不归 unboundTasks 管（objectIds.has 直接不通过）
    insertTask(db, {
      id: "tsk_unknown_obj",
      relatedObject: { kind: "nonexistent_object", id: "x" },
      payload: {},
    });
    // kind 在 objectGraph 内但 workflowNodeId 指向不存在的节点，属于悬挂绑定，也要进 unboundTasks
    insertTask(db, {
      id: "tsk_stale_node",
      relatedObject: { kind: "asset", id: "ast_1" },
      payload: { workflowNodeId: "nonexistent_node" },
    });

    const view = readProjectWorkflowView(db, "prj_1");
    const unboundIds = view.unboundTasks.map((t) => t.id);
    expect(unboundIds).toContain("tsk_unbound");
    expect(unboundIds).toContain("tsk_stale_node");
    expect(unboundIds).not.toContain("tsk_bound");
    expect(unboundIds).not.toContain("tsk_unknown_obj");
  });

  it("returns empty structures when no tasks exist for the project", () => {
    const db = makeDb();
    const view = readProjectWorkflowView(db, "prj_1");
    expect(view.tasks).toEqual([]);
    expect(view.unboundTasks).toEqual([]);
    for (const obj of view.objects) {
      expect(obj.taskCount).toBe(0);
      expect(obj.instanceRefs).toEqual([]);
    }
    for (const node of view.nodes) {
      expect(node.taskIds).toEqual([]);
      expect(node.taskCountsByState).toEqual({});
    }
  });

  it("falls back to comic_drama when projectType is unknown", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzlePath);
    db.insert(users)
      .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_unknown",
        userId: "usr_1",
        name: "UnknownType",
        projectType: "no_such_scenario",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(readProjectWorkflowView(db, "prj_unknown").scenarioId).toBe("comic_drama");
  });
});
