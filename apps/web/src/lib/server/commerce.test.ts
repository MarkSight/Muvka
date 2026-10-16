import { createDb, projects, runMigrations, users } from "@markartland/db";
import {
  AsyncJobPendingError,
  AsyncJobRejectedError,
  AsyncJobSubmissionUnknownError,
  OpenAiImageRejectedError,
  runOpenAiImage,
} from "@markartland/providers";
import { ProviderConfigSchema, ProviderDefSchema } from "@markartland/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComfySubmissionError } from "./comfySubmissionError";
import {
  DEFAULT_COMMERCE_CONFIG,
  accountCommerce,
  adjustAccount,
  balance,
  pendingReservations,
  reconcileReservation,
  reserveCredits,
  saveCommerceConfig,
  settleCredits,
  settleRecoveredMedia,
  withCreditCharge,
} from "./commerce";

const databases: ReturnType<typeof createDb>[] = [];
function fixture() {
  const db = createDb(":memory:");
  databases.push(db);
  runMigrations(db);
  db.insert(users)
    .values([
      { id: "u", name: "user", passwordHash: "h", createdAt: 1 },
      { id: "a", name: "admin", passwordHash: "h", role: "admin", createdAt: 1 },
    ])
    .run();
  db.insert(projects)
    .values({ id: "p", name: "project", userId: "u", createdAt: 1, updatedAt: 1 })
    .run();
  adjustAccount(db, "a", {
    userId: "u",
    tier: "plus",
    targetBalance: 100,
    expiresAt: null,
    requestId: "initial-grant",
    reason: "initial grant",
  });
  saveCommerceConfig(db, {
    ...DEFAULT_COMMERCE_CONFIG,
    version: 2,
    tariffs: [
      { providerId: "api", model: "m", kind: "text", unit: "token", creditsPerUnit: 0.01 },
      { providerId: "api", model: "m", kind: "image", unit: "image", creditsPerUnit: 10 },
      { providerId: "api", model: "m", kind: "video", unit: "second", creditsPerUnit: 2 },
      { providerId: "api", model: "m", kind: "tts", unit: "character", creditsPerUnit: 0.01 },
    ],
  });
  return db;
}
const input = {
  projectId: "p",
  providerId: "api",
  model: "m",
  kind: "image" as const,
  personal: false,
  requestId: "job1",
  maxUnits: 2,
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const db of databases.splice(0)) db.$client.close();
});
describe("commercial credit ledger", () => {
  it("reserves before external work, settles actual units and replays once", async () => {
    const db = fixture();
    const operation = vi.fn(async () => {
      expect(balance(db, "u")).toBe(80);
      return "/image.png";
    });
    await withCreditCharge(db, input, operation, () => 1);
    expect(balance(db, "u")).toBe(90);
    expect(await withCreditCharge(db, input, operation)).toBe("/image.png");
    expect(operation).toHaveBeenCalledTimes(1);
    await expect(withCreditCharge(db, { ...input, projectId: "other" }, operation)).rejects.toThrow(
      "idempotency_conflict",
    );
  });
  it("personal connections are free and administrators are unlimited only on server", async () => {
    const db = fixture();
    await withCreditCharge(db, { ...input, personal: true }, async () => "result");
    expect(balance(db, "u")).toBe(100);
    expect(accountCommerce(db, "a").unlimited).toBe(true);
    vi.stubEnv("NEXT_PUBLIC_MARKARTLAND_DEPLOYMENT", "local");
    expect(accountCommerce(db, "a").unlimited).toBe(false);
    await expect(withCreditCharge(db, input, async () => "bad")).rejects.toThrow(
      "official_server_required",
    );
  });
  it("blocks unpriced, zero-unit and overdrawn requests before external work", async () => {
    const db = fixture();
    const call = vi.fn(async () => "result");
    await expect(withCreditCharge(db, { ...input, model: "unknown" }, call)).rejects.toThrow(
      "price_unavailable",
    );
    await expect(withCreditCharge(db, { ...input, maxUnits: 11 }, call)).rejects.toThrow(
      "insufficient_credits",
    );
    await expect(withCreditCharge(db, { ...input, maxUnits: 0 }, call)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
  it("concurrent calls cannot spend the same balance", async () => {
    const db = fixture();
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = withCreditCharge(db, { ...input, maxUnits: 8 }, async () => {
      await hold;
      return "first";
    });
    await expect(
      withCreditCharge(db, { ...input, requestId: "second", maxUnits: 3 }, async () => "bad"),
    ).rejects.toThrow("insufficient_credits");
    finish();
    await first;
    expect(balance(db, "u")).toBe(20);
  });
  it("releases structured rejection and retries without a second release", async () => {
    const db = fixture();
    await expect(
      withCreditCharge(db, input, async () => {
        throw new AsyncJobRejectedError("denied", 401);
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(100);
    await withCreditCharge(db, input, async () => "ok");
    expect(balance(db, "u")).toBe(80);
  });
  it("untrusted error text cannot trigger a refund; uncertain results require reconciliation", async () => {
    const db = fixture();
    reserveCredits(db, { ...input, requestId: "active" });
    expect(pendingReservations(db)).toEqual([]);
    await expect(
      withCreditCharge(db, input, async () => {
        throw new Error("HTTP 401 rejected timeout");
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(60);
    await expect(withCreditCharge(db, input, async () => "duplicate")).rejects.toThrow(
      "billing_request_pending",
    );
    const rows = pendingReservations(db);
    expect(rows).toHaveLength(1);
    const adjustment = {
      reservationId: rows[0]!.id,
      failed: true,
      units: 0,
      reason: "confirmed provider failure",
    };
    reconcileReservation(db, "a", adjustment);
    reconcileReservation(db, "a", adjustment);
    expect(balance(db, "u")).toBe(80);
    expect(pendingReservations(db)).toEqual([]);
  });
  it.each(["text", "video", "tts"] as const)("meters %s with the configured unit", async (kind) => {
    const db = fixture();
    await withCreditCharge(db, { ...input, kind, maxUnits: 10 }, async () => "ok");
    expect(balance(db, "u")).toBe(kind === "video" ? 80 : 99);
  });
  it("freezes quotation version and settles recovered media only once", () => {
    const db = fixture();
    const quote = reserveCredits(db, { ...input, taskId: "task" });
    saveCommerceConfig(db, { ...DEFAULT_COMMERCE_CONFIG, version: 3 });
    settleRecoveredMedia(db, "task", "result", 1);
    settleRecoveredMedia(db, "task", "result", 1);
    expect(balance(db, "u")).toBe(90);
    expect(() => settleCredits(db, quote, 2)).toThrow("idempotency_conflict");
  });
  it("adjustments are idempotent, auditable and expire without deleting balance", () => {
    const db = fixture();
    const change = {
      userId: "u",
      tier: "pro",
      targetBalance: 50,
      expiresAt: Date.now() - 1,
      reason: "correction",
      requestId: "adjustment-1",
    };
    adjustAccount(db, "a", change);
    adjustAccount(db, "a", change);
    expect(accountCommerce(db, "u")).toMatchObject({ balance: 50, tier: "free" });
    expect(() => adjustAccount(db, "a", { ...change, targetBalance: 60 })).toThrow(
      "idempotency_conflict",
    );
    expect(() => db.$client.exec("DELETE FROM credit_ledger")).toThrow("immutable_credit_ledger");
    expect(
      db.$client.prepare("SELECT SUM(delta) AS value FROM credit_ledger WHERE user_id='u'").get(),
    ).toEqual({ value: 50 });
  });
  it("rejects stale versions, duplicate tariffs and mismatched service units", () => {
    const db = fixture();
    expect(() => saveCommerceConfig(db, { ...DEFAULT_COMMERCE_CONFIG, version: 2 })).toThrow(
      "version_conflict",
    );
    expect(() =>
      saveCommerceConfig(db, {
        ...DEFAULT_COMMERCE_CONFIG,
        version: 3,
        tariffs: [
          { providerId: "api", model: "m", kind: "video", unit: "image", creditsPerUnit: 1 },
        ],
      }),
    ).toThrow();
  });
});

/** 视频镜头的计费输入：2 积分 / 秒，5 秒预占 10 积分，夹具初始余额 100。 */
const videoInput = {
  ...input,
  kind: "video" as const,
  requestId: "video:task:shot:0",
  maxUnits: 5,
};
const ledgerKinds = (db: ReturnType<typeof createDb>) =>
  (
    db.$client
      .prepare(
        "SELECT kind, reference FROM credit_ledger WHERE reference LIKE 'video:%' ORDER BY rowid",
      )
      .all() as Array<{ kind: string; reference: string }>
  ).map((row) => `${row.kind}:${row.reference}`);

describe("ComfyUI 提交阶段决定预占是否释放（D-210 / Q1 窄范围）", () => {
  it.each(["connect", "upload"] as const)(
    "not_accepted（%s 阶段，/prompt 尚未发出）全额释放，同一 requestId 重入走 :retry 不叠加扣分",
    async (stage) => {
      const db = fixture();
      await expect(
        withCreditCharge(db, videoInput, async () => {
          throw new ComfySubmissionError("not_accepted", stage, new Error("connection refused"));
        }),
      ).rejects.toBeInstanceOf(ComfySubmissionError);
      expect(balance(db, "u")).toBe(100);
      expect(pendingReservations(db)).toEqual([]);
      expect(ledgerKinds(db)).toEqual([
        "reserve:video:task:shot:0:reserve",
        "release:video:task:shot:0:settle",
      ]);
      // 重提：不抛 billing_request_pending，新预占挂在 :retry 链上，成功后只扣一次。
      await withCreditCharge(db, videoInput, async () => "/video.mp4");
      expect(balance(db, "u")).toBe(90);
      expect(ledgerKinds(db)).toEqual([
        "reserve:video:task:shot:0:reserve",
        "release:video:task:shot:0:settle",
        "reserve:video:task:shot:0:retry:reserve",
        "settle:video:task:shot:0:retry:settle",
      ]);
    },
  );

  // 每个 maybe_accepted 出口（comfyClient.queuePrompt 的全部路径）：预占必须保留并记 uncertain。
  const maybeAccepted = [
    "socket hang up",
    "other side closed",
    "ECONNRESET",
    "ComfyUI rejected the workflow (502): bad gateway",
    "ComfyUI returned an unreadable response to the submission",
    "ComfyUI did not return a prompt id",
    "This operation was aborted (30s timeout)",
  ];
  it.each(maybeAccepted)(
    "maybe_accepted（%s）绝不释放：保留预占并记 uncertain",
    async (message) => {
      const db = fixture();
      await expect(
        withCreditCharge(db, videoInput, async () => {
          throw new ComfySubmissionError("maybe_accepted", "prompt_sent", new Error(message));
        }),
      ).rejects.toBeInstanceOf(ComfySubmissionError);
      expect(balance(db, "u")).toBe(90);
      expect(ledgerKinds(db)).toEqual([
        "reserve:video:task:shot:0:reserve",
        "uncertain:video:task:shot:0:uncertain",
      ]);
      await expect(withCreditCharge(db, videoInput, async () => "dup")).rejects.toThrow(
        "billing_request_pending",
      );
    },
  );

  it("maybe_accepted 被 AsyncJobPendingError 包一层（worker 的实际抛法）同样不释放", async () => {
    const db = fixture();
    const inner = new ComfySubmissionError("maybe_accepted", "prompt_sent", new Error("hang up"));
    await expect(
      withCreditCharge(db, videoInput, async () => {
        throw new AsyncJobPendingError("cnd_1", "pending", inner);
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(90);
    expect(ledgerKinds(db)).toContain("uncertain:video:task:shot:0:uncertain");
  });

  it("rejected（网关 4xx）不在窄范围内：保持原行为，不释放", async () => {
    const db = fixture();
    await expect(
      withCreditCharge(db, videoInput, async () => {
        throw new ComfySubmissionError("rejected", "prompt_sent", new Error("rejected (400)"));
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(90);
    expect(ledgerKinds(db)).not.toContain("release:video:task:shot:0:settle");
  });

  it("阶段标记是第二道闸：分类写成 not_accepted 但阶段是 prompt_sent 也不释放", async () => {
    const db = fixture();
    await expect(
      withCreditCharge(db, videoInput, async () => {
        throw new ComfySubmissionError("not_accepted", "prompt_sent", new Error("contradiction"));
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(90);
    expect(ledgerKinds(db)).toContain("uncertain:video:task:shot:0:uncertain");
  });

  it("not_accepted 嵌在 maybe_accepted 之下（cause 链）不能反向触发释放", async () => {
    const db = fixture();
    const deep = new ComfySubmissionError("not_accepted", "connect", new Error("refused"));
    const outer = new ComfySubmissionError("maybe_accepted", "prompt_sent", deep);
    await expect(
      withCreditCharge(db, videoInput, async () => {
        throw outer;
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(90);
  });

  it("只看阶段标记不看文案：带 not_accepted 字样的普通 Error 不释放", async () => {
    const db = fixture();
    await expect(
      withCreditCharge(db, videoInput, async () => {
        throw new Error("[comfy_submission_not_delivered] fake");
      }),
    ).rejects.toThrow();
    expect(balance(db, "u")).toBe(90);
  });
});

// 回归说明：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
describe("regression: 同步图片明确拒绝释放预占且限流可安全重试（2026-10-16-漫剧全流程故障修复）", () => {
  const imageProvider = ProviderDefSchema.parse({
    id: "api",
    name: "Fixture image provider",
    transport: "openai_image",
    endpoints: { baseUrl: "https://images.example.test/v1", submitPath: "/images/generations" },
    models: [{ kind: "image", name: "Fixture image model", modelName: "m" }],
  });
  const imageConfig = ProviderConfigSchema.parse({
    id: "fixture-config",
    providerId: "api",
    enabled: true,
    inputValues: { apiKey: "fixture-key" },
  });

  function imageOperation(fetchImpl: typeof fetch) {
    return async () => {
      await runOpenAiImage(
        imageProvider,
        imageConfig,
        { model: "m", prompt: "a cube" },
        { fetchImpl },
      );
      return "storage/images/result.png";
    };
  }

  function imageLedger(db: ReturnType<typeof createDb>) {
    return db.$client
      .prepare(
        "SELECT kind, reference, delta FROM credit_ledger WHERE reference LIKE ? ORDER BY rowid",
      )
      .all(`${input.requestId}:%`);
  }

  it.each([400, 401, 403, 429])(
    "图片 HTTP %i 明确拒绝后全额释放预占并保留既有账本凭证",
    async (status) => {
      const db = fixture();
      const earlierRows = db.$client.prepare("SELECT * FROM credit_ledger ORDER BY rowid").all();
      const fetchImpl = vi.fn(
        async () =>
          new Response(JSON.stringify({ error: { message: "Rejected input" } }), { status }),
      );

      await expect(
        withCreditCharge(db, input, imageOperation(fetchImpl), () => 1),
      ).rejects.toBeInstanceOf(OpenAiImageRejectedError);

      expect(balance(db, "u")).toBe(100);
      expect(imageLedger(db)).toEqual([
        { kind: "reserve", reference: "job1:reserve", delta: -20 },
        { kind: "release", reference: "job1:settle", delta: 20 },
      ]);
      expect(pendingReservations(db)).toEqual([]);
      expect(
        db.$client
          .prepare("SELECT * FROM credit_ledger ORDER BY rowid")
          .all()
          .slice(0, earlierRows.length),
      ).toEqual(earlierRows);
      expect(
        db.$client
          .prepare("SELECT SUM(delta) AS total FROM credit_ledger WHERE user_id = ?")
          .get("u"),
      ).toEqual({ total: balance(db, "u") });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it("429 后同一 requestId 可再次请求并只结算一次后续成功结果", async () => {
    const db = fixture();
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls++;
      return calls === 1
        ? new Response(JSON.stringify({ error: { message: "Rate limited" } }), { status: 429 })
        : new Response(
            JSON.stringify({ data: [{ url: "https://images.example.test/output.png" }] }),
            { status: 200 },
          );
    });
    const operation = vi.fn(imageOperation(fetchImpl));
    await expect(withCreditCharge(db, input, operation, () => 1)).rejects.toMatchObject({
      httpStatus: 429,
      retry: { retry: true },
    });

    await expect(withCreditCharge(db, input, operation, () => 1)).resolves.toBe(
      "storage/images/result.png",
    );
    const settledRows = imageLedger(db);
    expect(settledRows).toEqual([
      { kind: "reserve", reference: "job1:reserve", delta: -20 },
      { kind: "release", reference: "job1:settle", delta: 20 },
      { kind: "reserve", reference: "job1:retry:reserve", delta: -20 },
      { kind: "settle", reference: "job1:retry:settle", delta: 10 },
    ]);
    expect(balance(db, "u")).toBe(90);
    await expect(withCreditCharge(db, input, operation, () => 1)).resolves.toBe(
      "storage/images/result.png",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(operation).toHaveBeenCalledTimes(2);
    expect(imageLedger(db)).toEqual(settledRows);
    expect(pendingReservations(db)).toEqual([]);
  });

  it.each([408, 500, 503])("图片 HTTP %i 结果不明时保留预占并阻止再次请求", async (status) => {
    const db = fixture();
    const fetchImpl = vi.fn(async () => new Response("Upstream result unavailable", { status }));
    const operation = vi.fn(imageOperation(fetchImpl));

    await expect(withCreditCharge(db, input, operation, () => 1)).rejects.toBeInstanceOf(
      AsyncJobSubmissionUnknownError,
    );
    expect(balance(db, "u")).toBe(80);
    expect(imageLedger(db)).toEqual([
      { kind: "reserve", reference: "job1:reserve", delta: -20 },
      { kind: "uncertain", reference: "job1:uncertain", delta: 0 },
    ]);
    await expect(withCreditCharge(db, input, operation, () => 1)).rejects.toThrow(
      "billing_request_pending",
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("外层结果不明时不因 cause 内含明确拒绝而释放预占", async () => {
    const db = fixture();
    const failure = new AsyncJobSubmissionUnknownError(
      1,
      undefined,
      new OpenAiImageRejectedError("nested rejection", 401),
    );

    await expect(
      withCreditCharge(db, input, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(balance(db, "u")).toBe(80);
    expect(imageLedger(db)).toEqual([
      { kind: "reserve", reference: "job1:reserve", delta: -20 },
      { kind: "uncertain", reference: "job1:uncertain", delta: 0 },
    ]);
  });
});
