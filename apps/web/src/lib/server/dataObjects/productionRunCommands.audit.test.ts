import { join } from "node:path";
import {
  type ToolContext,
  buildAgentToolRegistry,
  createToolApprovalCredential,
  toolApprovalArgsHash,
} from "@markartland/agent";
import {
  type MarkArtLandDb,
  createDb,
  productionEvents,
  productionRuns,
  runMigrations,
} from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtureContext = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../context", () => ({ serverContext: () => ({ db: fixtureContext.db }) }));

import { registerProductionAgentTools } from "../agent";
import { readProductionDecision, requestProductionDecision } from "../productionDecisions";
import { controlRun } from "./productionRunCommands";

const migrations = join(__dirname, "../../../../../../packages/db/drizzle");
const secret = "audit-control-fixture-secret";
let db: MarkArtLandDb;

function context(projectId: string): ToolContext {
  return {
    projectId,
    sessionId: "audit-session",
    approval: { hmacSecret: secret },
    state: {
      read: async () => ({}),
      write: async () => ({}),
      searchMemory: async () => [],
      createTask: async () => ({}),
      cancelTask: async () => ({}),
      cancelAllTasks: async () => ({}),
    },
    enqueueInjection: () => {},
    runSubagent: async () => "",
  };
}

function approved(args: Record<string, unknown>) {
  return createToolApprovalCredential(
    {
      requestId: "audit-approval",
      status: "approved",
      projectId: "project-A",
      sessionId: "audit-session",
      turnId: "audit-turn",
      toolCallId: "audit-call",
      toolName: "submit_action",
      toolArgsHash: toolApprovalArgsHash(args),
      expiresAt: Date.now() + 60_000,
      policyVersion: "production-control-v1",
    },
    secret,
  );
}

function tools() {
  const registry = buildAgentToolRegistry();
  registerProductionAgentTools(registry);
  return registry;
}

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(db, migrations);
  fixtureContext.db = db;
  for (const suffix of ["A", "B"]) {
    db.insert(productionRuns)
      .values({
        id: `run-${suffix}`,
        projectId: `project-${suffix}`,
        scenario: "comic_drama",
        planId: `plan-${suffix}`,
        planRevision: 0,
        status: "running",
        executionMode: "interactive",
        expectedDeliverables: [],
        requestId: `request-${suffix}`,
        requestHash: `hash-${suffix}`,
        revision: 0,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
});

describe("regression: Agent 决策只使用认证用户身份（2026-09-30）", () => {
  const request = {
    runId: "run-A",
    decisionId: "audit-decision",
    kind: "style" as const,
    question: "采用确认画风？",
    snapshotHash: "audit-snapshot",
    requestId: "audit-request",
  };
  const args = {
    runId: request.runId,
    decisionId: request.decisionId,
    displayedSnapshotHash: request.snapshotHash,
    answer: {
      resolution: "approved",
      payload: { choice: "原画风" },
      answeredBy: "伪造用户",
      answeredAtMs: 1,
    },
  };
  const ownerContext = {
    projectId: "project-A",
    actor: "agent" as const,
    source: "agent_tool" as const,
    operationId: "audit-decision-request",
  };
  beforeEach(() => {
    expect(requestProductionDecision(db, ownerContext, request).ok).toBe(true);
  });

  it("合法回答成功，模型给出的回答人和时间都不改变可信来源", async () => {
    const trusted = { ...context("project-A"), authenticatedActorId: "usr_authenticated" };
    expect(await tools().execute("resolve_decision", args, trusted)).toMatchObject({
      decisionId: request.decisionId,
      status: "resolved",
    });
    const result = readProductionDecision(db, ownerContext, request.runId, request.decisionId);
    expect(result).toMatchObject({
      ok: true,
      value: {
        decision: { answers: [{ answeredBy: "usr_authenticated", resolution: "approved" }] },
      },
    });
    if (result.ok) expect(result.value.decision.answers[0]?.answeredAtMs).toBeGreaterThan(1);
  });

  it("没有认证用户的后台/模型调用不能回答决策", async () => {
    expect(await tools().execute("resolve_decision", args, context("project-A"))).toMatchObject({
      error: "invalid_transition",
    });
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "decision_resolved"),
    ).toHaveLength(0);
  });

  it("认证身份不能放宽项目或快照隔离", async () => {
    const wrongProject = { ...context("project-B"), authenticatedActorId: "usr_authenticated" };
    expect(await tools().execute("resolve_decision", args, wrongProject)).toMatchObject({
      error: "not_found",
    });
    const trusted = { ...context("project-A"), authenticatedActorId: "usr_authenticated" };
    expect(
      await tools().execute(
        "resolve_decision",
        { ...args, displayedSnapshotHash: "过期" },
        trusted,
      ),
    ).toMatchObject({ error: "version_conflict" });
    expect(
      db
        .select()
        .from(productionEvents)
        .all()
        .filter((event) => event.type === "decision_resolved"),
    ).toHaveLength(0);
  });
});

// 事故与验收：docs/fixlog/2026-09-30-audit-agent-chain.md（F-B2-002/F-E2-001）。
describe("regression: 生产控制必须绑定当前项目（2026-09-30）", () => {
  it.each(["pause", "resume", "cancel"] as const)(
    "owner 缺失范围拒绝 %s 且没有事件/更新",
    (action) => {
      const result = controlRun(
        db,
        { actor: "agent", source: "agent_tool", operationId: "audit" },
        {
          runId: "run-B",
          action,
          actor: "agent",
        },
      );
      expect(result).toMatchObject({ ok: false, code: "invalid_input" });
      expect(
        db
          .select()
          .from(productionRuns)
          .all()
          .every((run) => run.revision === 0),
      ).toBe(true);
      expect(db.select().from(productionEvents).all()).toHaveLength(0);
    },
  );

  it.each(["pause", "resume", "cancel"] as const)(
    "A 工具及其合法批准票据都不能对 B %s",
    async (action) => {
      const args = { runId: "run-B", action, reason: "用户要求" };
      const result = await tools().execute("submit_action", args, context("project-A"), {
        toolCallId: "audit-call",
        turnId: "audit-turn",
        approvalCredential: approved(args),
      });
      expect(result).toMatchObject({ error: "not_found" });
      expect(
        db
          .select()
          .from(productionRuns)
          .all()
          .every((run) => run.revision === 0),
      ).toBe(true);
      expect(db.select().from(productionEvents).all()).toHaveLength(0);
    },
  );

  it.each([undefined, "", "   ", "暂停检查"])("当前项目 reason=%s 遵循命令契约", async (reason) => {
    const args = { runId: "run-A", action: "pause", ...(reason !== undefined ? { reason } : {}) };
    expect(await tools().execute("submit_action", args, context("project-A"))).toMatchObject({
      runId: "run-A",
      status: "paused",
    });
    expect(db.select().from(productionEvents).all()).toHaveLength(1);
  });

  it("合法取消仍要求批准，批准重放只更新当前项目", async () => {
    const registry = tools();
    const args = { runId: "run-A", action: "cancel" };
    expect(await registry.execute("submit_action", args, context("project-A"))).toMatchObject({
      error: { code: "approval_required" },
    });
    expect(db.select().from(productionEvents).all()).toHaveLength(0);
    expect(
      await registry.execute("submit_action", args, context("project-A"), {
        toolCallId: "audit-call",
        turnId: "audit-turn",
        approvalCredential: approved(args),
      }),
    ).toMatchObject({ runId: "run-A", status: "cancelled" });
    expect(
      db
        .select()
        .from(productionRuns)
        .all()
        .find((run) => run.id === "run-B")?.revision,
    ).toBe(0);
  });
});
