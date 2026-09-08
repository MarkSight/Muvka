// 回归来源：docs/fixlog/2026-09-07-节点开发结果审查修复.md
import { join } from "node:path";
import {
  createDb,
  operationNodeRevisions,
  productionEvents,
  productionOperations,
  productionRuns,
  projects,
  runMigrations,
  users,
  workflowDefinitions,
} from "@markartland/db";
import { OperationEdgeSchema } from "@markartland/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  addOperation,
  createWorkflow,
  linkOperations,
  updateOperation,
} from "./dataObjects/operationCommands";
import { getOperationView, listOperationAttempts } from "./operationReadModel";
import {
  advanceNodeRun,
  evaluateDagReadiness,
  parseWorkflowNodeOperationKey,
  startWorkflowRun,
} from "./operationRuns";
const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.$client.close();
});
function fixture() {
  const db = createDb(":memory:");
  databases.push(db);
  runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
  db.insert(users).values({ id: "user", name: "user", passwordHash: "x", createdAt: 1 }).run();
  for (const id of ["p1", "p2"])
    db.insert(projects).values({ id, userId: "user", name: id, createdAt: 1, updatedAt: 1 }).run();
  createWorkflow(db, { projectId: "p1", workflowId: "wf1", requestId: "w1" });
  createWorkflow(db, { projectId: "p2", workflowId: "wf2", requestId: "w2" });
  return db;
}
function add(
  db: ReturnType<typeof createDb>,
  operationId: string,
  workflowId = "wf1",
  projectId = "p1",
) {
  return addOperation(db, {
    projectId,
    workflowId,
    operationId,
    category: "operation",
    kind: "image.generate",
    requestId: `add-${operationId}`,
  });
}
function seed(
  db: ReturnType<typeof createDb>,
  runId: string,
  projectId: string,
  nodeId: string,
  stamp: number,
) {
  db.insert(productionRuns)
    .values({
      id: runId,
      projectId,
      scenario: "workflow",
      planId: projectId === "p1" ? "wf1" : "wf2",
      planRevision: 0,
      schemaVersion: 1,
      status: "running",
      executionMode: "auto",
      revision: 0,
      expectedDeliverables: [],
      requestId: runId,
      requestHash: runId,
      createdAt: stamp,
      updatedAt: stamp,
    })
    .run();
  db.insert(productionOperations)
    .values({
      id: `attempt_${runId}`,
      projectId,
      runId,
      operationKey: `wf_node::${runId}::${nodeId}::1`,
      attempt: 1,
      inputHash: "hash",
      state: "registered",
      outputRefs: [],
      updatedAt: stamp,
    })
    .run();
}
describe("regression: 节点开发结果审查（2026-09-07）", () => {
  // 回归来源：docs/fixlog/2026-09-07-backlog-audit.md
  it.each(["paused", "cancelled_attempt", "duplicate"])("运行回调保护：%s", (mode) => {
    const db = fixture();
    add(db, "a");
    add(db, "b");
    const context = {
      projectId: "p1",
      actor: "user" as const,
      source: "api" as const,
      operationId: "start",
    };
    const started = startWorkflowRun(db, context, {
      projectId: "p1",
      workflowRevisionId: "wf1",
      workflowRevision: 2,
      nodeIds: ["a", "b"],
      edges: [
        OperationEdgeSchema.parse({
          id: "ab",
          type: "depends_on",
          sourceNodeId: "a",
          targetNodeId: "b",
        }),
      ],
      requestId: "protected-run",
      actor: "user",
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const input = {
      runId: started.value.runId,
      completedNodeId: "a",
      outcome: "succeeded",
      expectedRunRevision: 0,
      actor: "user",
    };
    if (mode === "paused") db.$client.exec("UPDATE production_runs SET status = 'paused'");
    if (mode === "cancelled_attempt")
      db.$client.exec("UPDATE production_operations SET state = 'cancelled'");
    const result = advanceNodeRun(db, context, input);
    if (mode === "cancelled_attempt") {
      expect(result.ok).toBe(false);
      expect(db.select().from(productionOperations).all()[0]!.state).toBe("cancelled");
      expect(db.select().from(productionRuns).all()[0]!.revision).toBe(0);
    } else if (mode === "paused") {
      expect(result.ok).toBe(true);
      expect(db.select().from(productionRuns).all()[0]!.status).toBe("paused");
      expect(db.select().from(productionOperations).all()).toHaveLength(1);
      expect(db.select().from(productionOperations).all()[0]!.state).toBe("succeeded");
    } else {
      expect(result.ok).toBe(true);
      const before = db.select().from(productionRuns).all();
      const replay = advanceNodeRun(db, context, {
        ...input,
        expectedRunRevision: before[0]!.revision,
      });
      expect(replay.ok).toBe(true);
      expect(db.select().from(productionRuns).all()).toEqual(before);
      if (replay.ok) expect(replay.value.newlyReadyNodes).toEqual([]);
    }
  });
  it("重复修改请求返回原结果且不同内容冲突", () => {
    const db = fixture();
    add(db, "n");
    const input = {
      projectId: "p1",
      workflowId: "wf1",
      operationId: "n",
      expectedRevision: 0,
      label: "updated",
      requestId: "u1",
    };
    const first = updateOperation(db, input);
    expect(first.ok).toBe(true);
    expect(updateOperation(db, input)).toEqual(first);
    expect(updateOperation(db, { ...input, label: "different" }).ok).toBe(false);
    expect(db.select().from(operationNodeRevisions).all()).toHaveLength(2);
  });
  it("旧节点库补label列且重复迁移不丢失数据", () => {
    const db = fixture();
    add(db, "n");
    db.$client.exec("ALTER TABLE operation_edges DROP COLUMN label");
    runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
    runMigrations(db, join(__dirname, "../../../../../packages/db/drizzle"));
    expect(
      db.$client
        .prepare("PRAGMA table_info(operation_edges)")
        .all()
        .some((row: any) => row.name === "label"),
    ).toBe(true);
    expect(db.select().from(operationNodeRevisions).all()).toHaveLength(1);
  });
  it("启动时登记节点失败必须回滚整个run与事件", () => {
    const db = fixture();
    add(db, "a");
    db.$client.exec(
      "CREATE TRIGGER fail_registration BEFORE INSERT ON production_operations BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const context = {
      projectId: "p1",
      actor: "user" as const,
      source: "api" as const,
      operationId: "start",
    };
    expect(() =>
      startWorkflowRun(db, context, {
        projectId: "p1",
        workflowRevisionId: "wf1",
        workflowRevision: 1,
        nodeIds: ["a"],
        edges: [],
        requestId: "run",
        actor: "user",
      }),
    ).toThrow("injected");
    expect(db.select().from(productionRuns).all()).toHaveLength(0);
    expect(db.select().from(productionEvents).all()).toHaveLength(0);
  });
  it("推进run失败必须回滚已写入的节点结果", () => {
    const db = fixture();
    add(db, "a");
    const context = {
      projectId: "p1",
      actor: "user" as const,
      source: "api" as const,
      operationId: "start",
    };
    const result = startWorkflowRun(db, context, {
      projectId: "p1",
      workflowRevisionId: "wf1",
      workflowRevision: 1,
      nodeIds: ["a"],
      edges: [],
      requestId: "run",
      actor: "user",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    db.$client.exec(
      "CREATE TRIGGER fail_advance BEFORE UPDATE ON production_runs BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    expect(() =>
      advanceNodeRun(db, context, {
        runId: result.value.runId,
        completedNodeId: "a",
        outcome: "succeeded",
        expectedRunRevision: 0,
        actor: "user",
      }),
    ).toThrow("injected");
    expect(db.select().from(productionOperations).all()[0]!.state).toBe("registered");
    expect(db.select().from(productionRuns).all()[0]!.revision).toBe(0);
  });
  it("连续两次修改使用最新修订", () => {
    const db = fixture();
    add(db, "n");
    expect(
      updateOperation(db, {
        projectId: "p1",
        workflowId: "wf1",
        operationId: "n",
        expectedRevision: 0,
        label: "v1",
        requestId: "u1",
      }).ok,
    ).toBe(true);
    expect(
      updateOperation(db, {
        projectId: "p1",
        workflowId: "wf1",
        operationId: "n",
        expectedRevision: 1,
        label: "v2",
        requestId: "u2",
      }).ok,
    ).toBe(true);
  });
  it("不能用另一个合法project修改节点", () => {
    const db = fixture();
    add(db, "n");
    expect(
      updateOperation(db, {
        projectId: "p2",
        workflowId: "wf1",
        operationId: "n",
        expectedRevision: 0,
        label: "hijack",
        requestId: "u",
      }).ok,
    ).toBe(false);
    expect(db.select().from(operationNodeRevisions).all()).toHaveLength(1);
  });
  it("不同工作流可使用同名逻辑节点", () => {
    const db = fixture();
    expect(add(db, "n").ok).toBe(true);
    expect(add(db, "n", "wf2", "p2").ok).toBe(true);
  });
  it("数据连线缺失端口不能入库", () => {
    const db = fixture();
    add(db, "a");
    add(db, "b");
    expect(
      linkOperations(db, {
        projectId: "p1",
        workflowId: "wf1",
        edgeId: "e",
        type: "data",
        sourceNodeId: "a",
        targetNodeId: "b",
        requestId: "link",
      }).ok,
    ).toBe(false);
  });
  it("分页后仍然保留项目和精确节点过滤", () => {
    const db = fixture();
    seed(db, "r1", "p1", "node", 30);
    seed(db, "r2", "p1", "node", 10);
    seed(db, "secret", "p2", "other", 20);
    const first = listOperationAttempts(db, { projectId: "p1", operationId: "node", limit: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = listOperationAttempts(db, {
      projectId: "p1",
      operationId: "node",
      limit: 1,
      cursor: first.value.nextCursor,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.value.items.map((x) => x.attemptId)).toEqual(["attempt_r2"]);
  });
  it("节点ID的下划线不作为SQL通配符", () => {
    const db = fixture();
    seed(db, "r1", "p1", "node_a", 30);
    seed(db, "r2", "p1", "nodeXa", 40);
    const result = listOperationAttempts(db, { projectId: "p1", operationId: "node_a" });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.totalCount).toBe(1);
  });
  it("最新运行不被旧运行的高attempt覆盖", () => {
    const db = fixture();
    seed(db, "old", "p1", "node", 10);
    seed(db, "new", "p1", "node", 20);
    const result = getOperationView(db, { projectId: "p1", operationId: "node" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.latestAttempt?.attemptId).toBe("attempt_new");
      expect(result.value.workflowId).toBe("wf1");
    }
  });
  it("未知节点完成回调不得改变run修订", () => {
    const db = fixture();
    add(db, "a");
    const context = {
      projectId: "p1",
      actor: "user" as const,
      source: "api" as const,
      operationId: "start",
    };
    const result = startWorkflowRun(db, context, {
      projectId: "p1",
      workflowRevisionId: "wf1",
      workflowRevision: db
        .select()
        .from(workflowDefinitions)
        .all()
        .find((w) => w.id === "wf1")!.revision,
      nodeIds: ["a"],
      edges: [],
      requestId: "run",
      actor: "user",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const response = advanceNodeRun(db, context, {
      runId: result.value.runId,
      completedNodeId: "missing",
      outcome: "succeeded",
      expectedRunRevision: result.value.revision,
      actor: "user",
    });
    expect(response.ok).toBe(false);
  });
  it("同一运行请求键不同内容必须冲突", () => {
    const db = fixture();
    add(db, "a");
    add(db, "b");
    const context = {
      projectId: "p1",
      actor: "user" as const,
      source: "api" as const,
      operationId: "start",
    };
    const input = {
      projectId: "p1",
      workflowRevisionId: "wf1",
      workflowRevision: db
        .select()
        .from(workflowDefinitions)
        .all()
        .find((w) => w.id === "wf1")!.revision,
      nodeIds: ["a"],
      edges: [],
      requestId: "run",
      actor: "user",
    };
    expect(startWorkflowRun(db, context, input).ok).toBe(true);
    expect(startWorkflowRun(db, context, { ...input, nodeIds: ["b"] }).ok).toBe(false);
  });
  it("依赖失败传播与节点数组顺序无关", () => {
    const edges = [
      OperationEdgeSchema.parse({
        id: "ab",
        type: "depends_on",
        sourceNodeId: "a",
        targetNodeId: "b",
      }),
      OperationEdgeSchema.parse({
        id: "bc",
        type: "depends_on",
        sourceNodeId: "b",
        targetNodeId: "c",
      }),
    ];
    const states = evaluateDagReadiness(
      ["c", "b", "a"],
      edges,
      new Map([["a", { state: "failed", attempt: 3 }]]),
    );
    expect(states.get("c")).toBe("blocked");
  });
  it("取消的执行不可重新变成ready", () => {
    expect(
      evaluateDagReadiness(["a"], [], new Map([["a", { state: "cancelled", attempt: 1 }]])).get(
        "a",
      ),
    ).toBe("cancelled");
  });
  it("尝试key拒绝附加片段或非整数", () => {
    expect(parseWorkflowNodeOperationKey("wf_node::r::n::1oops")).toBeNull();
    expect(parseWorkflowNodeOperationKey("wf_node::r::n::1::extra")).toBeNull();
  });
});
