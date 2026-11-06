/**
 * `operationReadModel.ts` 的契约测试：工作流/算子视图的统一读模型、可用动作判定与游标分页。
 */
import { createWorkflow } from "./dataObjects/operationCommands";

import { join } from "node:path";
import {
  createDb,
  productionEvents,
  productionOperations,
  productionRuns,
  projects,
  runMigrations,
  users,
} from "@muvka/db";
import { LEGACY_ONLY_KINDS, type RunStatus } from "@muvka/shared";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  type WorkflowAction,
  getAvailableWorkflowActions,
  getOperationAttempt,
  getOperationView,
  getWorkflowView,
  listOperationAttempts,
} from "./operationReadModel";

// ── 测试夹具 ───────────────────────────────────────────────────────────────────

const MIGRATIONS = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, MIGRATIONS);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P1", createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

function seedWorkflowRun(
  db: ReturnType<typeof makeDb>,
  overrides: Partial<{
    id: string;
    projectId: string;
    status: RunStatus;
    planId: string;
    planRevision: number;
    revision: number;
    createdAt: number;
    updatedAt: number;
  }> = {},
) {
  const id = overrides.id ?? "wfr_1";
  const projectId = overrides.projectId ?? "prj_1";
  const at = Date.now();
  db.insert(productionRuns)
    .values({
      id,
      projectId,
      scenario: "workflow",
      planId: overrides.planId ?? "wf_1",
      planRevision: overrides.planRevision ?? 1,
      schemaVersion: 1,
      status: overrides.status ?? "running",
      executionMode: "auto",
      revision: overrides.revision ?? 0,
      expectedDeliverables: [],
      requestId: `req-${id}`,
      requestHash: `req-${id}`,
      createdAt: overrides.createdAt ?? at,
      updatedAt: overrides.updatedAt ?? at,
    })
    .run();
  return id;
}

function seedRunStartedEvent(
  db: ReturnType<typeof makeDb>,
  runId: string,
  projectId: string,
  nodeIds: string[],
  edgeCount = 0,
) {
  const edges = [];
  for (let i = 0; i < edgeCount; i++) {
    edges.push({
      id: `e_${i}`,
      type: "data",
      sourceNodeId: nodeIds[i],
      targetNodeId: nodeIds[i + 1] ?? nodeIds[0],
      condition: null,
      label: "",
    });
  }
  db.insert(productionEvents)
    .values({
      id: `pev_${runId}_start`,
      projectId,
      runId,
      seq: 1,
      type: "run_started",
      payloadSchemaVersion: 1,
      payload: { nodeIds, edges },
      actor: "system",
      createdAt: Date.now(),
    })
    .run();
}

function seedNodeOperation(
  db: ReturnType<typeof makeDb>,
  runId: string,
  projectId: string,
  nodeId: string,
  attempt: number,
  state: string,
) {
  const opKey = `wf_node::${runId}::${nodeId}::${attempt}`;
  db.insert(productionOperations)
    .values({
      id: `wop_${runId}_${nodeId}_${attempt}`,
      projectId,
      runId,
      operationKey: opKey,
      attempt,
      inputHash: opKey,
      state,
      outputRefs: [],
      updatedAt: Date.now(),
    })
    .run();
}

// ── 可用动作 ───────────────────────────────────────────────────────────────────

describe("getAvailableWorkflowActions", () => {
  const cases: [string, RunStatus | null, string | null, WorkflowAction[]][] = [
    ["no run yet", null, null, ["start", "view_graph"]],
    ["running", "running", null, ["pause", "cancel", "view_graph", "view_history"]],
    ["paused", "paused", null, ["resume", "cancel", "view_graph", "view_history"]],
    ["completed", "completed", "succeeded", ["view_graph", "view_history"]],
    ["cancelled", "cancelled", "cancelled", ["view_graph", "view_history"]],
    [
      "blocked + partial_failed",
      "blocked",
      "partial_failed",
      ["cancel", "retry_failed", "view_graph", "view_history"],
    ],
    [
      "partial_failed while running",
      "running",
      "partial_failed",
      ["pause", "cancel", "retry_failed", "view_graph", "view_history"],
    ],
  ];

  it.each(cases)("%s", (_label, runStatus, workflowStatus, expected) => {
    const actions = getAvailableWorkflowActions(runStatus, workflowStatus);
    expect(actions.sort()).toEqual([...expected].sort());
  });
});

// ── getWorkflowView ────────────────────────────────────────────────────────

describe("getWorkflowView", () => {
  it("returns view with currentRun populated when a run exists", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db);
    seedRunStartedEvent(db, runId, "prj_1", ["node_a", "node_b"], 1);
    seedNodeOperation(db, runId, "prj_1", "node_a", 1, "succeeded");

    const result = getWorkflowView(db, {
      workflowId: "wf_1",
      projectId: "prj_1",
      includeGraph: true,
      includeRunState: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.workflowId).toBe("wf_1");
    expect(result.value.currentRun).not.toBeNull();
    expect(result.value.currentRun!.status).toBe("running");
    expect(result.value.currentRun!.summary.totalNodes).toBe(2);
    expect(result.value.currentRun!.nodeStates).toHaveLength(2);
    expect(result.value.graph).not.toBeNull();
  });

  it("returns currentRun as null when no runs exist", () => {
    const db = makeDb();
    createWorkflow(db, { projectId: "prj_1", workflowId: "wf_unknown", requestId: "create" });
    const result = getWorkflowView(db, {
      workflowId: "wf_unknown",
      projectId: "prj_1",
      includeGraph: true,
      includeRunState: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.currentRun).toBeNull();
    expect(result.value.availableActions).toContain("start");
  });

  it("returns graph as null when includeGraph is false", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db);
    seedRunStartedEvent(db, runId, "prj_1", ["node_a"], 0);

    const result = getWorkflowView(db, {
      workflowId: "wf_1",
      projectId: "prj_1",
      includeGraph: false,
      includeRunState: true,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.graph).toBeNull();
    expect(result.value.currentRun).not.toBeNull();
  });

  it("returns runState as null when includeRunState is false", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db);
    seedRunStartedEvent(db, runId, "prj_1", ["node_a"], 0);

    const result = getWorkflowView(db, {
      workflowId: "wf_1",
      projectId: "prj_1",
      includeGraph: true,
      includeRunState: false,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.currentRun).toBeNull();
    expect(result.value.graph).not.toBeNull();
  });

  it("validates invalid input", () => {
    const db = makeDb();
    const result = getWorkflowView(db, {
      workflowId: "",
      projectId: "prj_1",
      includeGraph: true,
      includeRunState: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("invalid_input");
  });
});

// ── getOperationView ───────────────────────────────────────────────────────

describe("getOperationView", () => {
  it("returns operation details with latest attempt", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db, { status: "running" });
    seedRunStartedEvent(db, runId, "prj_1", ["node_a", "node_b"], 1);
    seedNodeOperation(db, runId, "prj_1", "node_a", 1, "running");
    seedNodeOperation(db, runId, "prj_1", "node_a", 2, "succeeded");

    const result = getOperationView(db, {
      operationId: "node_a",
      projectId: "prj_1",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.operationId).toBe("node_a");
    // 最新一次算子（attempt 2）状态是 succeeded → NodeRunState 为 succeeded。
    expect(result.value.state).toBe("succeeded");
    expect(result.value.attemptCount).toBe(2);
    expect(result.value.latestAttempt).not.toBeNull();
    expect(result.value.latestAttempt!.attempt).toBe(2);
    expect(result.value.recentAttemptCount).toBe(2);
  });

  it("returns error when operation does not exist", () => {
    const db = makeDb();
    const result = getOperationView(db, {
      operationId: "nonexistent",
      projectId: "prj_1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("reference_unavailable");
  });
});

// ── getOperationAttempt ────────────────────────────────────────────────────

describe("getOperationAttempt", () => {
  it("returns full attempt details", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db);
    seedRunStartedEvent(db, runId, "prj_1", ["node_a"], 0);
    seedNodeOperation(db, runId, "prj_1", "node_a", 1, "succeeded");

    const result = getOperationAttempt(db, {
      attemptId: `wop_${runId}_node_a_1`,
      projectId: "prj_1",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.attempt).toBe(1);
    expect(result.value.state).toBe("succeeded");
    expect(result.value.operationKey).toBe(`wf_node::${runId}::node_a::1`);
  });

  it("returns error when attempt does not exist", () => {
    const db = makeDb();
    const result = getOperationAttempt(db, {
      attemptId: "nonexistent",
      projectId: "prj_1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("reference_unavailable");
  });
});

// ── listOperationAttempts（游标分页） ────────────────────────────────────────────

describe("listOperationAttempts", () => {
  it("returns empty list when no attempts exist", () => {
    const db = makeDb();
    const result = listOperationAttempts(db, {
      operationId: "node_a",
      projectId: "prj_1",
      cursor: null,
      limit: 20,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toHaveLength(0);
    expect(result.value.nextCursor).toBeNull();
    expect(result.value.totalCount).toBe(0);
  });

  it("returns paginated attempts sorted by recency", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db, { status: "running" });
    seedRunStartedEvent(db, runId, "prj_1", ["node_a"], 0);
    seedNodeOperation(db, runId, "prj_1", "node_a", 1, "failed");
    seedNodeOperation(db, runId, "prj_1", "node_a", 2, "succeeded");

    const result = listOperationAttempts(db, {
      operationId: "node_a",
      projectId: "prj_1",
      cursor: null,
      limit: 10,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toHaveLength(2);
    expect(result.value.totalCount).toBe(2);

    // 第一项（最新 attempt，attempt 2）给完整详情。
    const firstItem = result.value.items[0]!;
    expect("frozenInput" in firstItem).toBe(true);
    if ("attempt" in firstItem) expect(firstItem.attempt).toBe(2);

    // 第二项是摘要。
    const secondItem = result.value.items[1]!;
    // 摘要项不带 frozenInput。
    expect("frozenInput" in secondItem).toBe(false);
    if ("attempt" in secondItem) expect(secondItem.attempt).toBe(1);
  });

  it("respects the limit parameter", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db, { status: "running" });
    seedRunStartedEvent(db, runId, "prj_1", ["node_a"], 0);
    for (let i = 1; i <= 5; i++) {
      seedNodeOperation(db, runId, "prj_1", "node_a", i, "failed");
    }

    const result = listOperationAttempts(db, {
      operationId: "node_a",
      projectId: "prj_1",
      cursor: null,
      limit: 2,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toHaveLength(2);
    expect(result.value.nextCursor).not.toBeNull();
    expect(result.value.totalCount).toBe(5);
  });

  it("returns no nextCursor when all items fit in one page", () => {
    const db = makeDb();
    const runId = seedWorkflowRun(db, { status: "running" });
    seedRunStartedEvent(db, runId, "prj_1", ["node_a"], 0);
    seedNodeOperation(db, runId, "prj_1", "node_a", 1, "succeeded");

    const result = listOperationAttempts(db, {
      operationId: "node_a",
      projectId: "prj_1",
      cursor: null,
      limit: 10,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toHaveLength(1);
    expect(result.value.nextCursor).toBeNull();
  });
});

describe("legacyOnly 集合（D-810）", () => {
  it("识别任务不是遗留算子类型，legacyOnly 集合保持原样", () => {
    expect([...LEGACY_ONLY_KINDS]).toEqual(["tts", "lipsync"]);
    expect(LEGACY_ONLY_KINDS.map(String)).not.toContain("transcription");
    expect(LEGACY_ONLY_KINDS.map(String)).not.toContain("speech_transcription");
  });
});
