/**
 * Agent 记忆域的集中验收：决策候选提取、Pin/召回、archive 读取、项目删除清理与入口归属。
 *
 * 为什么混用真库与源码断言：召回预算、provenance、幂等重试这些要真跑 SQLite 才看得出来（`:memory:` 加迁移），
 * 所以前半段是真库集成；「对话组件保持纯对话面、浏览与编辑入口只在 Settings → Memory」属于跨文件接线，读源
 * 码文本即可。`@tanstack/react-query` 被换成记录调用的测试替身，组件走 `renderToStaticMarkup`。
 * fixture：`makeDb()` 每次起一个内存库并跑 `packages/db/drizzle` 迁移，用例之间不共享数据；种子数据固定两个
 * 项目（`prj_memory` / `prj_other`）用来验证项目隔离；LLM 由 `LlmResponse` 假响应顶替，不访问网络；组件文案
 * 以 props 传入标签对象，不依赖 i18n Provider。
 * 被扫描文件：`AgentConversation.tsx` 与 `components/settings/MemorySection.tsx`，前者文件头登记了注释禁区。
 * 来源：`docs/designs/2026-08-12-产品核心工作流闭环演进.md` 第 6 节（MEM 归档/召回/决策与 Pin）；owner 表见
 * `docs/designs/_map.md` 的域归属表。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmCallInput, LlmResponse } from "@markartland/agent";
import { applyCacheMarkers, recentTail } from "@markartland/agent";
import {
  type MarkArtLandDb,
  agentContextPins,
  agentDecisionCandidates,
  agentSessions,
  createDb,
  creativeMemory,
  projects,
  runMigrations,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DICTIONARIES } from "../../lib/i18n/dictionaries";
import {
  extractDecisionCandidatesFromPersistedTurn,
  parseDecisionExtractionResponse,
} from "../../lib/server/agentDecisionExtraction";
import { buildAgentRecallContext } from "../../lib/server/agentRecallContext";
import {
  deleteContextPin,
  listContextPins,
  pinContextMessage,
  unpinContextMessage,
  updateContextPin,
} from "../../lib/server/dataObjects/contextPinCommands";
import { createOperationContext } from "../../lib/server/dataObjects/contracts";
import {
  confirmDecisionCandidate,
  createDecisionCandidate,
  deleteConfirmedDecision,
  editDecisionCandidate,
  listConfirmedDecisions,
  rejectDecisionCandidate,
} from "../../lib/server/dataObjects/decisionCommands";
import { purgeProject } from "../../lib/server/projectDeletion";
import { buildProjectAgentTurnContext } from "../../lib/server/promptInjectionPolicy";

const queryHarness = vi.hoisted(() => ({
  states: new Map<
    string,
    { isLoading: boolean; data?: unknown; error: unknown; isPending?: boolean }
  >(),
  queryFns: new Map<string, () => Promise<unknown>>(),
  mutations: [] as Array<{
    mutationFn: (input: unknown) => Promise<unknown>;
    onSuccess?: (value: unknown) => void;
    onError?: (error: unknown) => void;
  }>,
  invalidations: [] as unknown[],
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    invalidateQueries: (input: unknown) => {
      queryHarness.invalidations.push(input);
      return Promise.resolve();
    },
  }),
  useQuery: (options: { queryKey: readonly unknown[]; queryFn: () => Promise<unknown> }) => {
    const name = String(options.queryKey[0]);
    queryHarness.queryFns.set(name, options.queryFn);
    return queryHarness.states.get(name) ?? { isLoading: false, data: undefined, error: null };
  },
  useMutation: (options: {
    mutationFn: (input: unknown) => Promise<unknown>;
    onSuccess?: (value: unknown) => void;
    onError?: (error: unknown) => void;
  }) => {
    queryHarness.mutations.push(options);
    return { mutate: vi.fn(), isPending: false, error: null };
  },
}));

import { ContextRecallControls, type ContextRecallControlsLabels } from "./ContextRecallControls";
import { DecisionLog, type DecisionLogLabels } from "./DecisionLog";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const noUsage = { promptTokens: 0, completionTokens: 0 };
// vitest 给这些客户端组件做 SSR 时走的是 classic JSX runtime，得自己把 React 挂到 globalThis。
(globalThis as typeof globalThis & { React: typeof React }).React = React;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({
      id: "usr_memory",
      name: "Memory User",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  for (const [index, projectId] of ["prj_memory", "prj_other"].entries()) {
    db.insert(projects)
      .values({
        id: projectId,
        userId: "usr_memory",
        name: `Memory project ${index}`,
        createdAt: index + 1,
        updatedAt: index + 1,
      })
      .run();
  }
  seedSession(db, "prj_memory", "ses_memory", [
    { id: "msg_user", role: "user", content: "Use the blue palette" },
    { id: "msg_assistant", role: "assistant", content: "Blue palette confirmed" },
    { id: "msg_tool_call", role: "assistant", content: "", parts: [{ type: "tool-invocation" }] },
    { id: "msg_tool_result", role: "tool", content: "tool result" },
  ]);
  seedSession(db, "prj_other", "ses_other", [
    { id: "msg_other", role: "assistant", content: "Other project secret" },
  ]);
  return db;
}

function seedSession(
  db: MarkArtLandDb,
  projectId: string,
  id: string,
  messages: Array<{ id: string; role: string; content: string; parts?: unknown[] }>,
): void {
  db.insert(agentSessions)
    .values({
      id,
      projectId,
      systemPrompt: "FROZEN_PROMPT_BYTES\nline-two",
      messages: [],
      transcript: {
        version: 1,
        messages,
        pendingUserQuestion: null,
        turn: null,
        revision: 1,
      },
      chunks: [],
      model: "test-model",
      title: id,
      deletedAt: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function operation(projectId = "prj_memory", actor: "user" | "system" = "user") {
  return createOperationContext({
    projectId,
    actor,
    source: actor === "user" ? "api" : "task",
    operationId: `${projectId}:${actor}:test`,
  });
}

function llmResponse(
  text: string,
  finishReason: LlmResponse["finishReason"] = "stop",
): LlmResponse {
  return { text, toolCalls: [], usage: noUsage, finishReason };
}

function completedTurn(overrides: Record<string, unknown> = {}) {
  return {
    projectId: "prj_memory",
    sessionId: "ses_memory",
    turnId: "turn_completed",
    state: "completed" as const,
    userText: "Please retain the explicit production decision.",
    assistantText: "Decision: keep the blue palette for the project.",
    operationId: "extract:turn_completed",
    ...overrides,
  };
}

function decisionLabels(): DecisionLogLabels {
  return {
    title: "Decision log",
    provisional: "Provisional",
    confirmed: "Confirmed",
    rejected: "Rejected",
    source: "Source",
    decisionKey: "Decision key",
    fingerprint: "Fingerprint",
    edit: "Edit",
    save: "Save",
    confirm: "Confirm",
    reject: "Reject",
    merge: "Merge",
    keepBoth: "Keep both",
    conflict: "Conflict",
    empty: "Empty decisions",
    error: "Decision error",
    permissionDenied: "Decision permission denied",
    sourceSession: "Session",
    sourceTurn: "Turn",
    loading: "Loading decisions",
    cancel: "Cancel",
  };
}

function recallLabels(): ContextRecallControlsLabels {
  return {
    projectMemory: "Project memory",
    archivedConversation: "Archived conversation",
    searchArchive: "Search archive",
    searchArchivePlaceholder: "Search archived conversation",
    archiveResults: "Archive results",
    readArchive: "Read archive",
    archiveUnavailable: "Archive unavailable",
    archiveMetadataUnavailable: "Metadata unavailable",
    archiveFileUnavailable: "File unavailable",
    archiveLegacyUnavailable: "Legacy unavailable",
    archiveSessionUnavailable: "Session unavailable",
    pinnedMessages: "Pinned messages",
    unpinMessage: "Unpin",
    pinUnavailable: "Pin unavailable",
    deletePin: "Delete pin",
    deletePinConfirm: "Delete this pin?",
    recallContext: "Recall context",
    recallTruncated: "Recall truncated",
    recallUnavailable: "Recall unavailable",
    recallTruncatedCount: "Truncated count",
    recallUnavailableCount: "Unavailable count",
    loading: "Loading memory",
    empty: "Empty memory",
    error: "Memory error",
    permissionDenied: "Memory permission denied",
    previousPage: "Previous page",
    nextPage: "Next page",
    updatePin: "Update pin",
  };
}

beforeEach(() => {
  queryHarness.states.clear();
  queryHarness.queryFns.clear();
  queryHarness.mutations.length = 0;
  queryHarness.invalidations.length = 0;
  vi.restoreAllMocks();
});

describe("Agent memory 集中行为契约", () => {
  it("golden: completed persisted turn 正例提取、反例空候选、规范化去重与幂等重试", async () => {
    const db = makeDb();
    const positive = vi.fn(async (input: LlmCallInput) => {
      expect(input.tools).toEqual([]);
      expect(input.messages).toEqual([
        {
          role: "user",
          content: JSON.stringify({
            userText: "Please retain the explicit production decision.",
            assistantText: "Decision: keep the blue palette for the project.",
          }),
        },
      ]);
      // 两个候选只有换行符不同（`\r\n` 与 `\n`）：规范化后落库的 content 必须统一成 `\n`，去重后只留一条。
      return llmResponse(
        JSON.stringify({
          version: 1,
          candidates: [
            { decisionKey: "visual.palette", title: "Palette", content: "Use blue\r\nthroughout" },
            { decisionKey: "visual.palette", title: "Palette", content: "Use blue\nthroughout" },
          ],
        }),
      );
    });
    const first = await extractDecisionCandidatesFromPersistedTurn(
      db,
      { call: positive },
      completedTurn(),
    );
    const retried = await extractDecisionCandidatesFromPersistedTurn(
      db,
      { call: positive },
      completedTurn(),
    );
    expect(first).toMatchObject({ ok: true, value: { reusedCount: 0 } });
    expect(retried).toMatchObject({ ok: true, value: { reusedCount: 1 } });
    expect(db.select().from(agentDecisionCandidates).all()).toHaveLength(1);
    expect(db.select().from(agentDecisionCandidates).all()[0]).toMatchObject({
      status: "provisional",
      decisionKey: "visual.palette",
      content: "Use blue\nthroughout",
    });

    const negative = vi.fn(async () => llmResponse(JSON.stringify({ version: 1, candidates: [] })));
    const none = await extractDecisionCandidatesFromPersistedTurn(
      db,
      { call: negative },
      completedTurn({ turnId: "turn_no_decision", operationId: "extract:no-decision" }),
    );
    expect(none).toMatchObject({ ok: true, value: { candidates: [], reusedCount: 0 } });
    expect(() =>
      parseDecisionExtractionResponse('prefix {"version":1,"candidates":[]} suffix'),
    ).toThrow("not valid JSON");
    expect(db.select().from(agentDecisionCandidates).all()).toHaveLength(1);
  });

  it("failed/cancelled/interrupted/waiting_input 零触发，provider/parser 可重试失败不污染 completed turn", async () => {
    const db = makeDb();
    for (const state of ["failed", "cancelled", "interrupted", "waiting_input"] as const) {
      const call = vi.fn(async () => llmResponse("{}"));
      const result = await extractDecisionCandidatesFromPersistedTurn(
        db,
        { call },
        completedTurn({ state }) as Parameters<
          typeof extractDecisionCandidatesFromPersistedTurn
        >[2],
      );
      expect(result).toMatchObject({ ok: false, code: "invalid_transition" });
      expect(call).not.toHaveBeenCalled();
    }

    const provider = await extractDecisionCandidatesFromPersistedTurn(
      db,
      { call: vi.fn(async () => Promise.reject(new Error("offline"))) },
      completedTurn({ turnId: "turn_provider", operationId: "extract:provider" }),
    );
    const parser = await extractDecisionCandidatesFromPersistedTurn(
      db,
      { call: vi.fn(async () => llmResponse("not-json")) },
      completedTurn({ turnId: "turn_parser", operationId: "extract:parser" }),
    );
    const incomplete = await extractDecisionCandidatesFromPersistedTurn(
      db,
      { call: vi.fn(async () => llmResponse('{"version":1,"candidates":[]}', "length")) },
      completedTurn({ turnId: "turn_length", operationId: "extract:length" }),
    );
    for (const result of [provider, parser, incomplete]) {
      expect(result).toMatchObject({ ok: false, code: "operation_failed", retryable: true });
    }
    expect(db.select().from(agentDecisionCandidates).all()).toHaveLength(0);
  });

  it("provisional 仅经 human edit/reject/confirm 写 decision provenance，冲突显式且删除即时失效", () => {
    const db = makeDb();
    const context = operation();
    const first = createDecisionCandidate(db, operation("prj_memory", "system"), {
      sessionId: "ses_memory",
      turnId: "turn_1",
      fingerprint: "fp_1",
      decisionKey: "visual.palette",
      title: "Palette",
      content: "Blue",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(
      editDecisionCandidate(db, operation("prj_memory", "system"), first.value.id, "usr_memory", {
        content: "Red",
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(
      editDecisionCandidate(db, context, first.value.id, "usr_memory", { content: "Deep blue" }),
    ).toMatchObject({ ok: true, value: { content: "Deep blue" } });
    const confirmed = confirmDecisionCandidate(db, context, first.value.id, {
      actorId: "usr_memory",
    });
    expect(confirmed).toMatchObject({
      ok: true,
      value: {
        candidate: { status: "confirmed", confirmedBy: "usr_memory" },
        decision: {
          kind: "decision",
          decisionKey: "visual.palette",
          sourceSessionId: "ses_memory",
          sourceTurnId: "turn_1",
          candidateFingerprint: "fp_1",
          confirmedBy: "usr_memory",
        },
      },
    });
    expect(db.select().from(creativeMemory).all()).toHaveLength(1);

    const second = createDecisionCandidate(db, operation("prj_memory", "system"), {
      sessionId: "ses_memory",
      turnId: "turn_2",
      fingerprint: "fp_2",
      decisionKey: "visual.palette",
      title: "Palette alternative",
      content: "Amber",
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const conflict = confirmDecisionCandidate(db, context, second.value.id, {
      actorId: "usr_memory",
    });
    expect(conflict).toMatchObject({
      ok: false,
      code: "version_conflict",
      details: { actions: ["merge", "keep_both"], decisionKey: "visual.palette" },
    });
    expect(
      confirmDecisionCandidate(db, context, second.value.id, {
        actorId: "usr_memory",
        conflictResolution: "keep_both",
      }),
    ).toMatchObject({ ok: true });

    const rejected = createDecisionCandidate(db, operation("prj_memory", "system"), {
      sessionId: "ses_memory",
      turnId: "turn_3",
      fingerprint: "fp_3",
      decisionKey: "visual.rejected",
      content: "Rejected",
    });
    expect(rejected.ok).toBe(true);
    if (!rejected.ok) return;
    expect(rejectDecisionCandidate(db, context, rejected.value.id, "usr_memory")).toMatchObject({
      ok: true,
      value: { status: "rejected" },
    });
    expect(
      confirmDecisionCandidate(db, context, rejected.value.id, { actorId: "usr_memory" }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });

    if (!confirmed.ok) return;
    expect(
      deleteConfirmedDecision(db, context, confirmed.value.decision.id, "usr_memory"),
    ).toMatchObject({ ok: true, value: { count: 1 } });
    expect(listConfirmedDecisions(db, context)).toMatchObject({
      ok: true,
      value: expect.not.arrayContaining([
        expect.objectContaining({ id: confirmed.value.decision.id }),
      ]),
    });
    expect(listConfirmedDecisions(db, operation("prj_other"))).toMatchObject({
      ok: true,
      value: [],
    });
  });

  it("新 session 每轮 recall 固定 decision→pin→archive，守住 scope、预算、截断与 unavailable 计数", () => {
    const db = makeDb();
    db.insert(creativeMemory)
      .values([
        {
          id: "decision_newer",
          projectId: "prj_memory",
          kind: "decision",
          title: "Newer",
          content: "Confirmed decision newer",
          decisionKey: "decision.newer",
          sourceSessionId: "ses_memory",
          sourceTurnId: "turn_newer",
          candidateFingerprint: "fp_newer",
          confirmedAt: 20,
          confirmedBy: "usr_memory",
          createdAt: 20,
          updatedAt: 20,
        },
        {
          id: "decision_unavailable",
          projectId: "prj_memory",
          kind: "decision",
          title: "Incomplete provenance",
          content: "Must not inject",
          decisionKey: "decision.incomplete",
          createdAt: 30,
          updatedAt: 30,
        },
      ])
      .run();
    const pin = pinContextMessage(db, operation(), {
      sessionId: "ses_memory",
      messageId: "msg_assistant",
      order: 4,
    });
    expect(pin.ok).toBe(true);
    const recalled = buildAgentRecallContext(db, operation(), {
      projectId: "prj_memory",
      sessionId: "ses_memory",
      tokenBudget: 2_048,
      archive: {
        projectId: "prj_memory",
        items: [
          {
            availability: "available",
            sessionId: "ses_memory",
            sessionTitle: "Archive",
            chunkId: "ses_memory:0",
            chunkIndex: 0,
            topics: "topic",
            createdAt: 1,
            snippet: "Archived source",
          },
          {
            availability: "unavailable",
            sessionId: "ses_memory",
            sessionTitle: "Archive",
            chunkId: "ses_memory:1",
            chunkIndex: 1,
            topics: "topic",
            createdAt: 0,
            unavailableReason: "file_missing",
          },
        ],
      },
    });
    expect(recalled.ok).toBe(true);
    if (!recalled.ok) return;
    expect(recalled.value.entries.map((entry) => entry.source)).toEqual([
      "confirmed_decision",
      "context_pin",
      "archive",
    ]);
    expect(recalled.value.text).toContain("source=confirmed_decision");
    expect(recalled.value.text).toContain("source=context_pin");
    expect(recalled.value.text).toContain("source=archive");
    expect(recalled.value.unavailableCount).toBe(2);
    expect(recalled.value.estimatedTokens).toBeLessThanOrEqual(recalled.value.tokenBudget);

    const truncated = buildAgentRecallContext(db, operation(), {
      projectId: "prj_memory",
      sessionId: "ses_memory",
      tokenBudget: 0,
    });
    expect(truncated).toMatchObject({ ok: true, value: { text: "", truncatedCount: 2 } });
    expect(
      buildAgentRecallContext(db, operation(), { projectId: "prj_other", sessionId: "ses_memory" }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      buildAgentRecallContext(db, operation(), {
        projectId: "prj_memory",
        sessionId: "ses_memory",
        archive: { projectId: "prj_other", items: [] },
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
  });

  it("pin 使用稳定 message.id，支持 enabled/order/unpin/re-pin；原文缺失 unavailable 且 durable pin 压缩后仍独立注入", () => {
    const db = makeDb();
    const first = pinContextMessage(db, operation(), {
      sessionId: "ses_memory",
      messageId: "msg_assistant",
      order: 9,
    });
    expect(first).toMatchObject({
      ok: true,
      value: { messageId: "msg_assistant", enabled: true, order: 9 },
    });
    if (!first.ok) return;
    expect(updateContextPin(db, operation(), first.value.id, { order: 2 })).toMatchObject({
      ok: true,
      value: { order: 2 },
    });
    expect(
      unpinContextMessage(db, operation(), { sessionId: "ses_memory", messageId: "msg_assistant" }),
    ).toMatchObject({ ok: true, value: { disabled: true } });
    const repinned = pinContextMessage(db, operation(), {
      sessionId: "ses_memory",
      messageId: "msg_assistant",
    });
    expect(repinned).toMatchObject({
      ok: true,
      value: { id: first.value.id, enabled: true, order: 2 },
    });

    db.update(agentSessions)
      .set({
        transcript: {
          version: 1,
          messages: [{ id: "msg_recent", role: "assistant", content: "Recent only" }],
          pendingUserQuestion: null,
          turn: null,
          revision: 2,
        },
      })
      .where(eq(agentSessions.id, "ses_memory"))
      .run();
    expect(listContextPins(db, operation(), { sessionId: "ses_memory" })).toMatchObject({
      ok: true,
      value: [{ id: first.value.id, message: { state: "unavailable" } }],
    });
    const stored = db
      .select()
      .from(agentContextPins)
      .where(eq(agentContextPins.id, first.value.id))
      .get();
    expect(stored?.snapshot).toBe("Blue palette confirmed");
    const recall = buildAgentRecallContext(db, operation(), {
      projectId: "prj_memory",
      sessionId: "ses_memory",
    });
    expect(recall).toMatchObject({
      ok: true,
      value: { text: expect.not.stringContaining("Blue palette confirmed"), unavailableCount: 1 },
    });

    db.update(agentSessions)
      .set({
        transcript: {
          version: 1,
          messages: [{ id: "msg_assistant", role: "assistant", content: "Blue palette confirmed" }],
          pendingUserQuestion: null,
          turn: null,
          revision: 3,
        },
      })
      .where(eq(agentSessions.id, "ses_memory"))
      .run();
    expect(
      buildAgentRecallContext(db, operation(), {
        projectId: "prj_memory",
        sessionId: "ses_memory",
      }),
    ).toMatchObject({
      ok: true,
      value: { text: expect.stringContaining("Blue palette confirmed") },
    });
    expect(deleteContextPin(db, operation(), first.value.id)).toMatchObject({
      ok: true,
      value: { deleted: true },
    });
    expect(listContextPins(db, operation(), { sessionId: "ses_memory" })).toMatchObject({
      ok: true,
      value: [],
    });

    const tail = recentTail(
      [
        { role: "user", content: "old" },
        {
          role: "assistant",
          content: "call",
          toolCalls: [{ id: "call_1", name: "inspect", arguments: {} }],
        },
        { role: "tool", content: "result", toolCallId: "call_1" },
        { role: "assistant", content: "recent" },
      ],
      3,
    );
    expect(tail.map((message) => message.role)).toEqual(["assistant", "tool", "assistant"]);
  });

  it("recall 不改变 legacy FrozenPrompt 字节、cache marker 与 approval waiting/resume transcript", () => {
    const db = makeDb();
    const before = buildProjectAgentTurnContext(db, "prj_memory", {
      stage: "agent",
      route: "/p/prj_memory/agent",
    });
    db.insert(creativeMemory)
      .values({
        id: "decision_context",
        projectId: "prj_memory",
        kind: "decision",
        title: "Context",
        content: "Durable context",
        decisionKey: "context.key",
        sourceSessionId: "ses_memory",
        sourceTurnId: "turn_context",
        candidateFingerprint: "fp_context",
        confirmedAt: 1,
        confirmedBy: "usr_memory",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const after = buildProjectAgentTurnContext(db, "prj_memory", {
      stage: "agent",
      route: "/p/prj_memory/agent",
    });
    expect(Buffer.from(after)).toEqual(Buffer.from(before));
    const detailed = buildProjectAgentTurnContext(
      db,
      "prj_memory",
      { stage: "agent" },
      {
        sessionId: "ses_memory",
        operation: { actor: "system", source: "api", operationId: "turn:recall" },
      },
    );
    expect(detailed).toMatchObject({
      ok: true,
      value: { text: expect.stringContaining("Durable context") },
    });
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.id, "ses_memory")).get()?.systemPrompt,
    ).toBe("FROZEN_PROMPT_BYTES\nline-two");

    const marked = applyCacheMarkers([
      { role: "system", content: "frozen" },
      { role: "user", content: "old", cacheMarker: true },
      { role: "user", content: "runtime recall", systemInjected: true },
      { role: "assistant", content: "latest" },
    ]);
    expect(marked.map((message) => message.cacheMarker ?? false)).toEqual([
      false,
      true,
      false,
      true,
    ]);

    const approvalTranscript = {
      version: 1,
      messages: [
        {
          id: "approval_message",
          role: "assistant",
          content: "",
          parts: [
            {
              type: "approval",
              approval: {
                type: "approval",
                requestId: "approval_1",
                status: "requested",
                projectId: "prj_memory",
                sessionId: "ses_memory",
                turnId: "turn_approval",
                toolCallId: "call_approval",
                toolName: "write_project_state",
                expiresAt: 1786579200000,
              },
            },
          ],
        },
      ],
      pendingUserQuestion: null,
      turn: { id: "turn_approval", state: "waiting_input", startedAt: 1 },
      revision: 1,
    };
    db.update(agentSessions)
      .set({ transcript: approvalTranscript })
      .where(eq(agentSessions.id, "ses_memory"))
      .run();
    buildProjectAgentTurnContext(db, "prj_memory", undefined, {
      sessionId: "ses_memory",
      operation: { actor: "system", source: "api", operationId: "approval:recall" },
    });
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.id, "ses_memory")).get()?.transcript,
    ).toEqual(approvalTranscript);
  });

  it("projectDeletion 清理 candidate/pin/decision，并让 archive 沿既有 session 删除策略", () => {
    const db = makeDb();
    const taskCenter = new TaskCenter(db, { pollMs: 100_000 });
    db.insert(creativeMemory)
      .values({
        id: "decision_purge",
        projectId: "prj_memory",
        kind: "decision",
        title: "Purge",
        content: "Purge decision",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(agentDecisionCandidates)
      .values({
        id: "candidate_purge",
        projectId: "prj_memory",
        sessionId: "ses_memory",
        turnId: "turn_purge",
        fingerprint: "fp_purge",
        decisionKey: "purge.key",
        content: "Purge candidate",
        status: "confirmed",
        confirmedMemoryId: "decision_purge",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(
      pinContextMessage(db, operation(), {
        sessionId: "ses_memory",
        messageId: "msg_assistant",
      }),
    ).toMatchObject({ ok: true });

    expect(purgeProject(db, taskCenter, "prj_memory", [])).toMatchObject({ ok: true });
    expect(db.select().from(agentDecisionCandidates).all()).toHaveLength(0);
    expect(db.select().from(agentContextPins).all()).toHaveLength(0);
    expect(
      db.select().from(creativeMemory).where(eq(creativeMemory.projectId, "prj_memory")).all(),
    ).toHaveLength(0);
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.projectId, "prj_memory")).all(),
    ).toHaveLength(0);
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.projectId, "prj_other")).all(),
    ).toHaveLength(1);
  });

  it("T012 API 先 requireProject/auth/schema，再返回 DomainResult；archive 与 project decision 分域", async () => {
    const db = makeDb();
    const guard = vi.fn(async (projectId: string) =>
      projectId === "prj_memory" ? { id: projectId } : null,
    );
    const actor = vi.fn(async () => "usr_memory" as string | null);
    vi.doMock("@/lib/server/guard", () => ({ requireProject: guard }));
    vi.doMock("@/lib/server/auth", () => ({ currentUserId: actor }));
    vi.doMock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
    const route = await import("../../app/api/projects/[projectId]/agent-memory/route");
    const params = (projectId: string) => ({ params: Promise.resolve({ projectId }) });

    const missing = await route.GET(
      new Request("http://local/api/projects/missing/agent-memory?resource=decisions"),
      params("missing"),
    );
    expect(missing.status).toBe(404);
    expect(guard).toHaveBeenCalledWith("missing");

    const invalid = await route.GET(
      new Request("http://local/api/projects/prj_memory/agent-memory?resource=pins"),
      params("prj_memory"),
    );
    expect(invalid.status).toBe(400);

    actor.mockResolvedValueOnce(null);
    const unauthorized = await route.POST(
      new Request("http://local/api/projects/prj_memory/agent-memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "candidate_reject", candidateId: "candidate" }),
      }),
      params("prj_memory"),
    );
    expect(unauthorized.status).toBe(401);

    const candidate = createDecisionCandidate(db, operation("prj_memory", "system"), {
      sessionId: "ses_memory",
      turnId: "turn_api",
      fingerprint: "fp_api",
      decisionKey: "api.key",
      content: "API decision",
    });
    expect(candidate.ok).toBe(true);
    if (!candidate.ok) return;
    const confirmation = await route.POST(
      new Request("http://local/api/projects/prj_memory/agent-memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "candidate_confirm", candidateId: candidate.value.id }),
      }),
      params("prj_memory"),
    );
    expect(confirmation.status).toBe(200);
    expect(await confirmation.json()).toMatchObject({
      confirmation: { decision: { kind: "decision" } },
    });
    const decisions = await route.GET(
      new Request("http://local/api/projects/prj_memory/agent-memory?resource=decisions&limit=20"),
      params("prj_memory"),
    );
    expect(await decisions.json()).toMatchObject({ decisions: { total: 1 } });
    const archive = await route.GET(
      new Request("http://local/api/projects/prj_memory/agent-memory?resource=archive&limit=20"),
      params("prj_memory"),
    );
    expect(await archive.json()).toMatchObject({ archive: { total: 0 } });
    vi.doUnmock("@/lib/server/guard");
    vi.doUnmock("@/lib/server/auth");
    vi.doUnmock("@/lib/server/context");
  });

  it("DecisionLog 真实渲染 loading/empty/error/content 互斥，并由 mutation contract 接线 edit/confirm/reject", async () => {
    queryHarness.states.set("agent-memory-decisions", { isLoading: true, error: null });
    let html = renderToStaticMarkup(
      <DecisionLog projectId="prj_memory" labels={decisionLabels()} />,
    );
    expect(html).toContain("Loading decisions");
    expect(html).not.toContain("Empty decisions");

    const permissionFetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "forbidden" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const permissionError = await queryHarness.queryFns
      .get("agent-memory-decisions")?.()
      .then(
        () => null,
        (error: unknown) => error,
      );
    queryHarness.states.set("agent-memory-decisions", {
      isLoading: false,
      data: undefined,
      error: permissionError,
    });
    html = renderToStaticMarkup(<DecisionLog projectId="prj_memory" labels={decisionLabels()} />);
    expect(html).toContain("Decision permission denied");
    expect(html).not.toContain("Empty decisions");
    permissionFetch.mockRestore();

    const errorFetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: "request_failed" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const genericError = await queryHarness.queryFns
      .get("agent-memory-decisions")?.()
      .then(
        () => null,
        (error: unknown) => error,
      );
    queryHarness.states.set("agent-memory-decisions", {
      isLoading: false,
      data: undefined,
      error: genericError,
    });
    html = renderToStaticMarkup(<DecisionLog projectId="prj_memory" labels={decisionLabels()} />);
    expect(html).toContain("Decision error");
    expect(html).not.toContain("Empty decisions");
    errorFetch.mockRestore();

    queryHarness.mutations.length = 0;
    queryHarness.states.set("agent-memory-decisions", {
      isLoading: false,
      data: { candidates: [], confirmed: [] },
      error: null,
    });
    html = renderToStaticMarkup(<DecisionLog projectId="prj_memory" labels={decisionLabels()} />);
    expect(html).toContain("Empty decisions");
    expect(html).not.toContain("Loading decisions");

    queryHarness.mutations.length = 0;
    queryHarness.states.set("agent-memory-decisions", {
      isLoading: false,
      data: {
        candidates: [
          {
            id: "candidate_ui",
            sessionId: "ses_memory",
            turnId: "turn_ui",
            fingerprint: "fp_ui",
            decisionKey: "ui.key",
            title: "UI candidate",
            content: "Visible candidate",
            status: "provisional",
          },
        ],
        confirmed: [],
      },
      error: null,
    });
    html = renderToStaticMarkup(<DecisionLog projectId="prj_memory" labels={decisionLabels()} />);
    expect(html).toContain("Visible candidate");
    expect(html).toContain("Confirm");
    expect(html).toContain("Reject");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ candidate: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const mutation = queryHarness.mutations[0];
    expect(mutation).toBeDefined();
    await mutation?.mutationFn({ action: "confirm", candidateId: "candidate_ui" });
    await mutation?.mutationFn({ action: "reject", candidateId: "candidate_ui" });
    await mutation?.mutationFn({
      action: "edit",
      candidateId: "candidate_ui",
      candidate: {
        id: "candidate_ui",
        sessionId: "ses_memory",
        turnId: "turn_ui",
        fingerprint: "fp_ui",
        decisionKey: "ui.key",
        title: "Edited",
        content: "Edited content",
        status: "provisional",
      },
    });
    expect(
      fetchMock.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit).body))),
    ).toEqual([
      { action: "candidate_confirm", candidateId: "candidate_ui" },
      { action: "candidate_reject", candidateId: "candidate_ui" },
      {
        action: "candidate_edit",
        candidateId: "candidate_ui",
        decisionKey: "ui.key",
        title: "Edited",
        content: "Edited content",
      },
    ]);
  });

  it("ContextRecallControls 真实渲染 pin/unavailable/recall/archive/page，并接线 update/delete/read", async () => {
    queryHarness.states.set("agent-memory-pins", {
      isLoading: false,
      error: null,
      data: {
        items: [
          {
            id: "pin_ui",
            messageId: "msg_assistant",
            enabled: true,
            order: 2,
            message: { state: "available", content: "Pinned UI content" },
          },
          {
            id: "pin_missing",
            messageId: "msg_missing",
            enabled: true,
            order: 3,
            message: { state: "unavailable" },
          },
        ],
      },
    });
    queryHarness.states.set("agent-memory-archive", {
      isLoading: false,
      error: null,
      data: {
        items: [
          {
            chunkId: "chunk_ui",
            sessionId: "ses_memory",
            sessionTitle: "Archived UI",
            chunkIndex: 0,
            topics: "topic",
            createdAt: 1,
            availability: "available",
            snippet: "Archive snippet",
          },
          {
            chunkId: "chunk_missing",
            sessionId: "ses_memory",
            sessionTitle: "Missing UI",
            chunkIndex: 1,
            topics: "topic",
            createdAt: 0,
            availability: "unavailable",
            unavailableReason: "file_missing",
          },
        ],
        offset: 0,
        limit: 20,
        total: 3,
        hasMore: true,
        nextOffset: 2,
      },
    });
    const html = renderToStaticMarkup(
      <ContextRecallControls
        projectId="prj_memory"
        sessionId="ses_memory"
        labels={recallLabels()}
        recall={{ truncatedCount: 2, unavailableCount: 1 }}
      />,
    );
    expect(html).toContain("Project memory");
    expect(html).toContain("Pinned UI content");
    expect(html).toContain("Pin unavailable");
    expect(html).toContain("Archive snippet");
    expect(html).toContain("File unavailable");
    expect(html).toContain("Previous page");
    expect(html).toContain("Next page");
    expect(html).toContain("Truncated count: 2");
    expect(html).toContain("Unavailable count: 1");

    const archiveQueryFetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          archive: {
            items: [],
            offset: 0,
            limit: 20,
            total: 0,
            hasMore: false,
            nextOffset: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await queryHarness.queryFns.get("agent-memory-archive")?.();
    expect(archiveQueryFetch).toHaveBeenCalledWith(
      "/api/projects/prj_memory/agent-memory?resource=archive&offset=0",
      expect.any(Object),
    );
    archiveQueryFetch.mockRestore();

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    expect(queryHarness.mutations).toHaveLength(3);
    await queryHarness.mutations[0]?.mutationFn({ pinId: "pin_ui", enabled: false, order: 5 });
    await queryHarness.mutations[1]?.mutationFn("pin_ui");
    await queryHarness.mutations[2]?.mutationFn({ sessionId: "ses_memory", chunkIndex: 0 });
    expect(
      fetchMock.mock.calls.map((call) => [
        String(call[0]),
        (call[1] as RequestInit | undefined)?.method,
      ]),
    ).toEqual([
      ["/api/projects/prj_memory/agent-memory", "PATCH"],
      ["/api/projects/prj_memory/agent-memory", "DELETE"],
      [
        "/api/projects/prj_memory/agent-memory?resource=archive&view=read&sessionId=ses_memory&chunkIndex=0",
        undefined,
      ],
    ]);
  });

  it("AgentConversation 入口使用稳定 message.id 且保持纯对话框，Settings→Memory 承载 DecisionLog/ContextRecallControls，三语字典含分页键且 key parity", () => {
    const conversation = readFileSync(join(__dirname, "AgentConversation.tsx"), "utf8");
    const memorySection = readFileSync(
      join(__dirname, "..", "settings", "MemorySection.tsx"),
      "utf8",
    );
    expect(conversation).toContain("messageId: message.id");
    expect(conversation).toContain(
      'action: pinnedMessageIds.has(message.id) ? "pin_unpin" : "pin_create"',
    );
    // 两个 Agent 入口（全页控制台与停靠面板）共用这个组件，它必须保持纯对话面；决策日志与上下文召回的
    // 浏览、编辑现在只在 Settings → Memory 里。
    expect(conversation).not.toContain("<DecisionLog");
    expect(conversation).not.toContain("<ContextRecallControls");
    expect(memorySection).toContain("<DecisionLog");
    expect(memorySection).toContain("<ContextRecallControls");

    const keys = Object.keys(DICTIONARIES.en).sort();
    expect(Object.keys(DICTIONARIES.zh).sort()).toEqual(keys);
    expect(Object.keys(DICTIONARIES.ja).sort()).toEqual(keys);
    for (const dictionary of Object.values(DICTIONARIES)) {
      expect(dictionary.agentMemoryPreviousPage).toBeTruthy();
      expect(dictionary.agentMemoryNextPage).toBeTruthy();
      expect(dictionary.agentMemoryDecisionLog).toBeTruthy();
      expect(dictionary.agentMemoryPinnedMessages).toBeTruthy();
      expect(dictionary.agentMemoryArchivedConversation).toBeTruthy();
    }
  });
});
