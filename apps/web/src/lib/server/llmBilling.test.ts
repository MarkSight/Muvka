import { join } from "node:path";
import { AgentSession, FrozenPrompt, LlmExecutionError, ToolRegistry } from "@markartland/agent";
import type { LlmCallInput, LlmClient, LlmResponse, LlmStreamHandlers } from "@markartland/agent";
import {
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount, balance } from "./commerce";
import { buildRecordingLlmClient } from "./llm";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

interface FakeBehavior {
  usage?: LlmResponse["usage"];
  fail?: Error;
}

function fakeClient(behavior: FakeBehavior) {
  const calls = { call: 0, stream: 0 };
  const base: LlmResponse = {
    text: "ok",
    toolCalls: [],
    usage: behavior.usage ?? { promptTokens: 10, completionTokens: 5 },
    finishReason: "stop",
  };
  const client: LlmClient = {
    async call(_input: LlmCallInput) {
      calls.call++;
      if (behavior.fail) throw behavior.fail;
      return { ...base, usage: behavior.usage ?? base.usage };
    },
    async stream(_input: LlmCallInput, _handlers: LlmStreamHandlers) {
      calls.stream++;
      if (behavior.fail) throw behavior.fail;
      return { ...base, usage: behavior.usage ?? base.usage };
    },
  };
  return { calls, client };
}

function ledgerKinds(db: ReturnType<typeof createDb>) {
  // 用 rowid 当插入顺序（同一毫秒内 `created_at` 会打平）。
  return db.$client.prepare("SELECT kind, delta FROM credit_ledger ORDER BY rowid").all() as {
    kind: string;
    delta: number;
  }[];
}

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_a", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  // 系统层官方连接，配了费率。
  db.insert(providerConfigs)
    .values({
      id: "pcf_official",
      providerId: "openai-compatible",
      userId: null,
      enabled: true,
      inputValues: { apiKey: "official-key", baseUrl: "https://official.example.test/v1" },
      enabledModels: ["custom"],
    })
    .run();
  db.insert(settings)
    .values({
      key: "commerce.config.v1",
      value: JSON.stringify({
        ...DEFAULT_COMMERCE_CONFIG,
        tariffs: [
          {
            providerId: "openai-compatible",
            model: "custom",
            kind: "text",
            unit: "token",
            creditsPerUnit: 1,
          },
        ],
      }),
    })
    .run();
  return db;
}

function seedBalance(db: ReturnType<typeof createDb>, target: number) {
  adjustAccount(db, "usr_admin", {
    userId: "usr_a",
    tier: "free",
    targetBalance: target,
    expiresAt: null,
    reason: "test seed",
    requestId: `seed-balance-${target}`,
  });
}

const CALL_INPUT: LlmCallInput = {
  system: "sys",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  purpose: "worker_text",
  model: "openai-compatible::custom",
};

describe("official text credit wiring (D-007/D-008)", () => {
  it("实时工具输入与推理穿过记录/计费宿主且只结算一次", async () => {
    const db = makeDb();
    try {
      seedBalance(db, 5_000_000);
      const start = vi.fn();
      const delta = vi.fn();
      const reasoning = vi.fn();
      const client = buildRecordingLlmClient(db, "prj_1", "test", {
        call: async () => {
          throw new Error("stream required");
        },
        stream: async (_input, handlers) => {
          handlers.onToolInputStart?.({ id: "w", name: "write_project_state" });
          handlers.onToolInputDelta?.({ id: "w", delta: '{"data":{"content":"逐字正文' });
          handlers.onReasoningDelta?.("实际推理");
          return {
            text: "done",
            toolCalls: [],
            usage: { promptTokens: 1, completionTokens: 1 },
            finishReason: "stop",
          };
        },
      });
      await client.stream?.(CALL_INPUT, {
        onToolInputStart: start,
        onToolInputDelta: delta,
        onReasoningDelta: reasoning,
      });
      expect(start).toHaveBeenCalledWith({ id: "w", name: "write_project_state" });
      expect(delta).toHaveBeenCalledWith({ id: "w", delta: '{"data":{"content":"逐字正文' });
      expect(reasoning).toHaveBeenCalledWith("实际推理");
      expect(ledgerKinds(db).filter((row) => row.kind === "settle")).toHaveLength(1);
    } finally {
      db.$client.close();
    }
  });
  // 对应 docs/fixlog/2026-10-07-story-stream-idle.md；session 与计费宿主实际执行，provider 流为 fake。
  it("regression: 故事骨架工具参数活动经过宿主后仍保持流存活（2026-10-07）", async () => {
    vi.useFakeTimers();
    const db = makeDb();
    try {
      seedBalance(db, 5_000_000);
      const inner: LlmClient = {
        async call() {
          throw new Error("expected stream");
        },
        async stream(_input, handlers) {
          handlers.onReasoningDelta?.("begin");
          for (let i = 0; i < 4; i++) {
            await new Promise((resolve) => setTimeout(resolve, 60_000));
            handlers.onActivity?.();
          }
          return {
            text: "骨架完成",
            toolCalls: [],
            usage: { promptTokens: 10, completionTokens: 5 },
            finishReason: "stop",
          };
        },
      };
      const client = buildRecordingLlmClient(db, "prj_1", "test", inner);
      const session = new AgentSession({
        sessionId: "s1",
        projectId: "prj_1",
        model: CALL_INPUT.model,
        llm: client,
        llmIdleTimeoutMs: 120_000,
        prompt: new FrozenPrompt({ rolePrompt: "creative", basePrompt: "save", skillsIndex: [] }),
        tools: new ToolRegistry(),
        skills: { find: () => undefined, index: () => [], all: () => [] },
        state: {
          read: async () => ({}),
          write: async () => ({ ok: true }),
          searchMemory: async () => [],
          createTask: async () => ({ taskId: "tsk_1" }),
          cancelTask: async () => ({ cancelled: true }),
          cancelAllTasks: async () => ({ cancelled: 0 }),
        },
      });
      const turn = session.send("生成故事骨架");
      const assertion = expect(turn).resolves.toBe("骨架完成");
      void assertion.catch(() => {});
      await vi.advanceTimersByTimeAsync(241_000);
      await assertion;
      expect(balance(db, "usr_a")).toBe(5_000_000 - 15);
      expect(ledgerKinds(db).map((row) => row.kind)).toEqual([
        "admin_adjustment",
        "reserve",
        "settle",
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      db.$client.close();
      vi.useRealTimers();
    }
  });

  it("reserves before the call and settles from returned usage on the official source", async () => {
    const db = makeDb();
    seedBalance(db, 5_000_000);
    const before = balance(db, "usr_a");
    const { calls, client } = fakeClient({});

    const client_ = buildRecordingLlmClient(db, "prj_1", "test", client);
    await client_.call(CALL_INPUT);

    expect(calls.call).toBe(1);
    const rows = ledgerKinds(db);
    expect(rows.map((row) => row.kind)).toEqual(["admin_adjustment", "reserve", "settle"]);
    const reserved = -rows[1]!.delta;
    const settledBack = rows[2]!.delta;
    // 实际用量 15 token、费率 1，只退回预扣与实收的差额。
    expect(before - balance(db, "usr_a")).toBe(15);
    expect(reserved - settledBack).toBe(15);
    expect(reserved).toBeGreaterThan(15); // 预扣只是授权上限，会大于实际用量
  });

  it("does not charge credits on a personal connection", async () => {
    const db = makeDb();
    seedBalance(db, 1000);
    db.insert(providerConfigs)
      .values({
        id: "pcf_personal",
        providerId: "openai-compatible",
        userId: "usr_a",
        enabled: true,
        inputValues: { apiKey: "mine", baseUrl: "https://mine.example.test/v1" },
        enabledModels: ["custom"],
      })
      .run();
    const before = balance(db, "usr_a");
    const { calls, client } = fakeClient({});

    const client_ = buildRecordingLlmClient(db, "prj_1", "test", client);
    await client_.call(CALL_INPUT);

    expect(calls.call).toBe(1);
    expect(balance(db, "usr_a")).toBe(before);
    expect(ledgerKinds(db).map((row) => row.kind)).toEqual(["admin_adjustment"]);
  });

  it("refuses the call before any network traffic when the balance is insufficient", async () => {
    const db = makeDb();
    seedBalance(db, 10);
    const { calls, client } = fakeClient({});

    const client_ = buildRecordingLlmClient(db, "prj_1", "test", client);
    await expect(client_.call(CALL_INPUT)).rejects.toThrow(/insufficient_credits/);

    expect(calls.call).toBe(0);
    expect(ledgerKinds(db).map((row) => row.kind)).toEqual(["admin_adjustment"]);
  });

  it("keeps the reservation pending for reconciliation when usage is missing", async () => {
    const db = makeDb();
    seedBalance(db, 5_000_000);
    const { calls, client } = fakeClient({ usage: { promptTokens: 0, completionTokens: 0 } });

    const client_ = buildRecordingLlmClient(db, "prj_1", "test", client);
    const response = await client_.call(CALL_INPUT);

    expect(response.text).toBe("ok");
    expect(calls.call).toBe(1);
    const rows = ledgerKinds(db);
    // 没有 settle 行：用量未知的成功不能按 0 计费。
    expect(rows.map((row) => row.kind)).toEqual(["admin_adjustment", "reserve", "uncertain"]);
    expect(balance(db, "usr_a")).toBe(5_000_000 - -rows[1]!.delta);
  });

  it("keeps the reservation and evidence when the stream is cancelled mid-flight", async () => {
    const db = makeDb();
    seedBalance(db, 5_000_000);
    const { client } = fakeClient({ fail: new LlmExecutionError("cancelled", "aborted") });

    const client_ = buildRecordingLlmClient(db, "prj_1", "test", client);
    await expect(client_.stream!(CALL_INPUT, { onTextDelta() {} })).rejects.toThrow(
      LlmExecutionError,
    );

    const rows = ledgerKinds(db);
    expect(rows.map((row) => row.kind)).toEqual(["admin_adjustment", "reserve", "uncertain"]);
  });

  it("releases the reservation when the provider confirms a rejection", async () => {
    const db = makeDb();
    seedBalance(db, 5_000_000);
    const rejection = new Error("401 invalid api key") as Error & {
      name: string;
      statusCode: number;
    };
    rejection.name = "AI_APICallError";
    rejection.statusCode = 401;
    const { calls, client } = fakeClient({ fail: rejection });

    const client_ = buildRecordingLlmClient(db, "prj_1", "test", client);
    await expect(client_.call(CALL_INPUT)).rejects.toThrow();

    expect(calls.call).toBe(1);
    const rows = ledgerKinds(db);
    // 明确被拒 → 用 release 结掉失败的预扣，余额恢复。
    expect(rows.map((row) => row.kind)).toEqual(["admin_adjustment", "reserve", "release"]);
    expect(balance(db, "usr_a")).toBe(5_000_000);
  });

  // 对应 docs/fixlog/2026-10-11-model-input-capacity-guard.md：401 这类明确拒绝一直重试不会变好，
  // 会把任务无限挂在队列里；判定写进错误的 `retry` 元信息，任务中心据此落失败。
  it("明确拒绝（401）在错误上标成不可重试，瞬时故障保持可重试", async () => {
    const db = makeDb();
    seedBalance(db, 5_000_000);
    const rejection = new Error("401 invalid api key") as Error & {
      name: string;
      statusCode: number;
    };
    rejection.name = "AI_APICallError";
    rejection.statusCode = 401;

    const refused = buildRecordingLlmClient(
      db,
      "prj_1",
      "test",
      fakeClient({ fail: rejection }).client,
    );
    await expect(refused.call(CALL_INPUT)).rejects.toMatchObject({
      code: "provider_error",
      retry: { retry: false, maxRetries: 0 },
    });

    const transient = new Error("503 upstream unavailable") as Error & {
      name: string;
      statusCode: number;
    };
    transient.name = "AI_APICallError";
    transient.statusCode = 503;
    const retrying = buildRecordingLlmClient(
      db,
      "prj_1",
      "test",
      fakeClient({ fail: transient }).client,
    );
    await expect(retrying.call(CALL_INPUT)).rejects.toMatchObject({
      code: "provider_error",
      retry: { retry: true },
    });
  });
});
