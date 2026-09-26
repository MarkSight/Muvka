import { join } from "node:path";
import { LlmExecutionError } from "@markartland/agent";
import type { LlmCallInput, LlmClient, LlmResponse, LlmStreamHandlers } from "@markartland/agent";
import {
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  settings,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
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
});
