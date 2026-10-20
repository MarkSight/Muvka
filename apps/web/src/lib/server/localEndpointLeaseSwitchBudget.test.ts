import { join } from "node:path";
import { createDb, projects, providerConfigs, runMigrations, settings, users } from "@muvka/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COMMERCE_CONFIG, adjustAccount } from "./commerce";
import { buildRecordingLlmClient } from "./llm";
import { localEndpointLease } from "./schedulerPolicy";

/**
 * 独立文件是刻意的：`localEndpointLease` 是 `globalThis` 上的进程单例，而租约的
 * `switchReadyAt`/`lastKind` 记录的是绝对时刻。同文件的其他用例各自重置假时钟后，
 * 残留状态会改变「换端点种类是否要等冷却」的判定结果，用例之间互相污染；
 * 本文件只保留这一条链路最长的时序回归，保证单例从干净状态出发。
 */
function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedLmStudio(db: ReturnType<typeof makeDb>) {
  db.insert(providerConfigs)
    .values({
      id: "pcf_lmstudio_switch",
      providerId: "lmstudio",
      enabled: true,
      inputValues: { baseUrl: "http://lmstudio.test/v1" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    })
    .run();
}

/**
 * 租约流程会走官方计费边界（D-007/D-008）发真实文本调用，因此所属项目需要
 * 一个可计费账户，并且 lmstudio 文本模型要有费率。
 */
function seedBillableLeaseProject(db: ReturnType<typeof makeDb>) {
  db.insert(users)
    .values({ id: "usr_switch", name: "Switch", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "project-switch",
      userId: "usr_switch",
      name: "Switch",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(settings)
    .values({
      key: "commerce.config.v1",
      value: JSON.stringify({
        ...DEFAULT_COMMERCE_CONFIG,
        tariffs: [
          {
            providerId: "lmstudio",
            model: "local-model",
            kind: "text",
            unit: "token",
            creditsPerUnit: 1,
          },
        ],
      }),
    })
    .run();
  adjustAccount(db, "usr_admin", {
    userId: "usr_switch",
    tier: "free",
    targetBalance: 1_000_000,
    expiresAt: null,
    reason: "lease switch test seed",
    requestId: "seed-switch-balance",
  });
}

function lmResponse(): Response {
  return Response.json({
    id: "chatcmpl-switch",
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: '{"ok":true}' },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 100; index += 1) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("local endpoint lease default wait budget", () => {
  it("regression: LM Studio text call outlives the 60s kind-switch cooldown behind a ComfyUI transport", async () => {
    const initialTime = Date.now();
    vi.useFakeTimers();
    const events: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/chat/completions")) {
          events.push("lmstudio:request");
          return lmResponse();
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    const db = makeDb();
    seedLmStudio(db);
    seedBillableLeaseProject(db);
    const client = buildRecordingLlmClient(db, "project-switch", "switch-test");
    let releaseComfy!: () => void;
    const comfyHeld = new Promise<void>((resolve) => {
      releaseComfy = resolve;
    });
    const holder = localEndpointLease.run(
      "comfyui",
      async () => {
        events.push("comfy:entered");
        await comfyHeld;
        events.push("comfy:released");
      },
      // 持锁方立即取得租约，测试只考察文本调用的等待。
      { switchWaitMs: 0 },
    );
    await Promise.resolve();
    const textCall = client.call({
      system: "system",
      messages: [{ role: "user", content: "text" }],
      tools: [],
      model: "lmstudio::local-model",
      purpose: "worker_text",
    });
    let settled: string | null = null;
    textCall.then(
      () => {
        settled = "resolved";
      },
      (error: unknown) => {
        settled = `rejected:${(error as Error).message}`;
      },
    );

    try {
      // 等待预算若还是旧的 15 分钟缺省值，假时钟走过 16 分钟 后文本调用必然已抛
      // `local_endpoint_lease_timeout`；修后的无期限排队必须让它仍在排队。
      await vi.advanceTimersByTimeAsync(16 * 60_000);
      await flushMicrotasks();
      expect(settled).toBeNull();
    } finally {
      releaseComfy();
      await holder;
      await vi.runAllTimersAsync();
    }

    await expect(textCall).resolves.toMatchObject({ text: '{"ok":true}' });
    expect(settled).toBe("resolved");
    expect(events).toEqual(["comfy:entered", "comfy:released", "lmstudio:request"]);
    const reset = await localEndpointLease.acquire("lmstudio", { switchWaitMs: 0 });
    vi.setSystemTime(initialTime);
    reset();
  });
  // docs/fixlog/2026-10-20-queue-without-timeout.md
  it.each(["call", "stream"] as const)(
    "regression: 文本 %s 排队取消不发请求（2026-10-20）",
    async (method) => {
      const db = makeDb();
      seedLmStudio(db);
      seedBillableLeaseProject(db);
      const client = buildRecordingLlmClient(db, "project-switch", "switch-test");
      const release = await localEndpointLease.acquire("comfyui", { switchWaitMs: 0 });
      const fetchImpl = vi.fn();
      vi.stubGlobal("fetch", fetchImpl);
      const controller = new AbortController();
      const input = {
        system: "system",
        messages: [{ role: "user" as const, content: "text" }],
        tools: [],
        model: "lmstudio::local-model",
        purpose: "worker_text" as const,
        abortSignal: controller.signal,
      };
      const result =
        method === "call" ? client.call(input) : client.stream!(input, { onTextDelta() {} });
      const assertion = expect(result).rejects.toThrow("cancelled");
      controller.abort();
      try {
        await assertion;
        expect(fetchImpl).not.toHaveBeenCalled();
      } finally {
        release();
        db.$client.close();
        vi.unstubAllGlobals();
      }
    },
  );
});
