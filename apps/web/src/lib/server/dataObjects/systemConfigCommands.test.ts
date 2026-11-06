import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  and,
  comfyApiFiles,
  createDb,
  creationScopes,
  eq,
  generationAttempts,
  generationRequestOutputs,
  generationRequests,
  isNull,
  modelBindings,
  providerConfigs,
  runMigrations,
  users,
} from "@muvka/db";
import { COMFYUI_LOCAL_GENERATION_PROFILES, COMFYUI_LOCAL_WORKFLOW_IDS } from "@muvka/providers";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import { TaskCenter } from "@muvka/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hydrateProviderConfig, readNetworkSecret } from "../secrets";
import { creationGenerationTaskInput } from "../taskSubmission";
import { applyTaskTerminalEffects } from "../taskTerminalEffects";
import { runCreationGeneration } from "../workers";
import { createCreationThread } from "./creationThreadCommands";
import { createGenerationRequest } from "./generationRequestCommands";
import {
  MissingRequiredProviderInputs,
  comfyWorkflowStableId,
  createComfyWorkflowFile,
  deleteComfyWorkflowFile,
  deleteProviderConfig,
  ensureComfyWorkflowFile,
  failComfyWorkflowFile,
  saveOutboundNetworkSettings,
  upsertGlobalModelBinding,
  upsertProviderConfig,
} from "./systemConfigCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  return db;
}

describe("system config commands", () => {
  it("saves official MiniMax credentials through the system provider contract", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "minimax")!;

    upsertProviderConfig(db, provider, {
      enabled: true,
      inputValues: { apiKey: "minimax-system-key" },
    });

    const row = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .get()!;
    expect(row.enabled).toBe(true);
    expect(hydrateProviderConfig(row).inputValues).toEqual({ apiKey: "minimax-system-key" });
    expect(provider.endpoints.baseUrl).toBe("https://api.minimax.io/anthropic/v1");
  });

  it("upserts provider config and preserves binding repair", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "generic-video")!;
    upsertProviderConfig(db, provider, { enabled: true, enabledModels: ["default"] });
    upsertProviderConfig(db, provider, { concurrency: 2 });
    const row = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .get()!;
    expect(row.enabled).toBe(true);
    expect(row.concurrency).toBe(2);
  });
  it.each([null, "usr_test"])(
    "regression: 修改凭证后旧检测失效，调度配置与启用开关保留检测（2026-09-11 / F-004，%s）",
    (owner) => {
      const db = makeDb();
      if (owner)
        db.insert(users)
          .values({ id: owner, name: owner, passwordHash: "h", locale: "zh", createdAt: 1 })
          .run();
      const provider = BUILTIN_PROVIDERS.find((row) => row.id === "lmstudio")!;
      upsertProviderConfig(db, provider, { enabled: false }, owner);
      const row = db.select().from(providerConfigs).get()!;
      const mark = () =>
        db
          .update(providerConfigs)
          .set({ lastTestOk: true, lastTestAt: 1000 })
          .where(eq(providerConfigs.id, row.id))
          .run();
      mark();
      upsertProviderConfig(db, provider, { concurrency: 2 }, owner);
      expect(db.select().from(providerConfigs).get()?.lastTestOk).toBe(true);
      upsertProviderConfig(
        db,
        provider,
        { inputValues: { baseUrl: "http://localhost:9999" } },
        owner,
      );
      expect(db.select().from(providerConfigs).get()).toMatchObject({
        lastTestOk: null,
        lastTestAt: null,
      });
      mark();
      // 单纯切启用开关不改凭证，测试结论保留（F-004）。
      upsertProviderConfig(db, provider, { enabled: true }, owner);
      expect(db.select().from(providerConfigs).get()).toMatchObject({
        lastTestOk: true,
        lastTestAt: 1000,
      });
      upsertProviderConfig(db, provider, { enabled: false }, owner);
      expect(db.select().from(providerConfigs).get()).toMatchObject({
        lastTestOk: true,
        lastTestAt: 1000,
      });
    },
  );
  it("upserts one global binding per slot", () => {
    const db = makeDb();
    upsertGlobalModelBinding(db, {
      kind: "video",
      slot: "default",
      providerId: "a",
      modelName: "one",
    });
    upsertGlobalModelBinding(db, {
      kind: "video",
      slot: "default",
      providerId: "b",
      modelName: "two",
    });
    expect(db.select().from(modelBindings).all()).toHaveLength(1);
    expect(db.select().from(modelBindings).all()[0]?.modelName).toBe("two");
  });
  it("keeps each user's personal connection isolated from the system tier and from each other (D1/D5/D7)", () => {
    const db = makeDb();
    db.insert(users)
      .values([
        { id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 },
        { id: "usr_b", name: "B", passwordHash: "h", locale: "en", createdAt: 1 },
      ])
      .run();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    const values = { apiKey: "system-key", baseUrl: "https://api.example.test/v1" };

    upsertProviderConfig(db, provider, { enabled: true, inputValues: values });
    upsertProviderConfig(db, provider, { enabled: true, inputValues: values }, "usr_a");
    upsertProviderConfig(db, provider, { enabled: true, inputValues: values }, "usr_b");

    const rows = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .all();
    // 三行互相独立（系统一份 + 每个用户一份），后一次保存不会覆盖前一次。
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([null, "usr_a", "usr_b"]));

    // D5：管理端的系统层视图（`isNull(userId)`）不出现个人行。
    const systemRows = db
      .select()
      .from(providerConfigs)
      .where(and(eq(providerConfigs.providerId, provider.id), isNull(providerConfigs.userId)))
      .all();
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.userId).toBeNull();

    // D7：删掉某个用户的个人行，不影响其他用户和系统行。
    deleteProviderConfig(db, provider.id, "usr_a");
    const remaining = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .all();
    expect(remaining.map((r) => r.userId).sort()).toEqual([null, "usr_b"].sort());

    // 再删一次（已经不存在）是无操作，不报错。
    expect(() => deleteProviderConfig(db, provider.id, "usr_a")).not.toThrow();
  });

  // 校验先于封存：必填检查失败时 `sealProviderInputValues` 还没跑，密钥文件里不能留下
  // 被拒提交的明文（外层事务回滚库行，密钥文件不回滚——孤儿明文只能靠顺序避免）。
  it("leaves no orphan plaintext secret behind when required inputs are missing", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "openai-compatible")!;
    // 密钥文件路径只有在非 VITEST 分支才真实落盘：临时关掉 VITEST 并指向临时 Data Root，
    // 直接观察「文件写没写」这个最终结果。
    const hadVitestEnv = process.env.VITEST;
    delete process.env.VITEST;
    const dataDir = mkdtempSync(join(tmpdir(), "seal-order-"));
    process.env.MUVKA_DATA_DIR = dataDir;
    try {
      expect(() =>
        upsertProviderConfig(db, provider, {
          enabled: false,
          inputValues: { apiKey: "orphan-secret" },
        }),
      ).toThrow(MissingRequiredProviderInputs);
      const secretsPath = join(dataDir, "security", "provider-secrets.json");
      expect(existsSync(secretsPath)).toBe(false);

      // 对照：成功保存必须真的落密钥文件，证明上面的断言不是恒真。
      upsertProviderConfig(db, provider, {
        inputValues: { apiKey: "real-secret", baseUrl: "https://a.test/v1" },
      });
      expect(existsSync(secretsPath)).toBe(true);
      const stored = JSON.parse(readFileSync(secretsPath, "utf8")) as Record<string, string>;
      expect(Object.values(stored)).toContain("real-secret");
      expect(Object.values(stored)).not.toContain("orphan-secret");
    } finally {
      if (hadVitestEnv !== undefined) process.env.VITEST = hadVitestEnv;
      delete process.env.MUVKA_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects a value save whose merged inputs still miss required fields (D-003)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "openai-compatible")!;
    expect(() =>
      upsertProviderConfig(db, provider, {
        enabled: false,
        inputValues: { apiKey: "k" },
      }),
    ).toThrow(MissingRequiredProviderInputs);
    expect(db.select().from(providerConfigs).all()).toHaveLength(0);

    // 完整保存能落库；只重存 baseUrl 也能通过，因为必填校验前会把已存的 key 合回来。
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "k", baseUrl: "https://a.test/v1" },
    });
    upsertProviderConfig(db, provider, {
      inputValues: { baseUrl: "https://b.test/v1" },
    });
    const row = db.select().from(providerConfigs).get()!;
    expect(Object.keys(row.inputValues).sort()).toEqual(["apiKey", "baseUrl"]);
    expect(row.inputValues.baseUrl).toBe("https://b.test/v1");
  });

  it("voids the stored test verdict when credentials change but keeps it otherwise (D-004)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    upsertProviderConfig(db, provider, {
      enabled: true,
      inputValues: { apiKey: "k1", baseUrl: "https://a.test/v1" },
    });
    const row = () => db.select().from(providerConfigs).get()!;

    db.update(providerConfigs)
      .set({ lastTestAt: 111, lastTestOk: true })
      .where(eq(providerConfigs.id, row().id))
      .run();

    // 改模型列表这类无关保存不得作废测试结论。
    upsertProviderConfig(db, provider, { enabledModels: ["m1"] });
    expect(row().lastTestOk).toBe(true);

    // 原样重存同一组值也不作废。
    upsertProviderConfig(db, provider, { inputValues: { apiKey: "k1" } });
    expect(row().lastTestOk).toBe(true);

    // 凭证变了就作废，即使存下来的引用形状完全一样。
    upsertProviderConfig(db, provider, { inputValues: { apiKey: "k2" } });
    expect(row().lastTestAt).toBeNull();
    expect(row().lastTestOk).toBeNull();
  });

  it("按 provider 输入声明的 required 判定：本地网关无 key 可保存，缺 baseUrl 被拒（F-003）", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "lmstudio")!;
    expect(() => upsertProviderConfig(db, provider, { inputValues: { apiKey: "" } })).toThrow(
      MissingRequiredProviderInputs,
    );
    upsertProviderConfig(db, provider, { inputValues: { baseUrl: "http://127.0.0.1:1234/v1" } });
    const row = db.select().from(providerConfigs).get()!;
    expect(row.inputValues.baseUrl).toBe("http://127.0.0.1:1234/v1");
    expect(row.inputValues.apiKey).toBeUndefined();
  });

  it("applies explicit clearKeys even when a draft re-submits the masked value (D-003)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "k1", baseUrl: "https://a.test/v1" },
    });
    // 前端草稿还带着掩码标记时清空 key。
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "•••" },
      clearKeys: ["apiKey"],
    });
    const row = db.select().from(providerConfigs).get()!;
    expect(row.inputValues.apiKey).toBeUndefined();
    expect(row.inputValues.baseUrl).toBe("https://a.test/v1");
    expect(row.lastTestOk).toBeNull();
  });

  it("ensureComfyWorkflowFile 已存在时不重置状态，新行才走 create（F-046）", () => {
    const db = makeDb();
    const input = { name: "Flow", kind: "video" as const, json: "{}" };
    const first = ensureComfyWorkflowFile(db, input);
    expect(first.created).toBe(true);
    db.update(comfyApiFiles)
      .set({ status: "ready" })
      .where(eq(comfyApiFiles.id, first.row.id))
      .run();
    const second = ensureComfyWorkflowFile(db, input);
    expect(second.created).toBe(false);
    expect(second.row.id).toBe(first.row.id);
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(1);
    expect(db.select().from(comfyApiFiles).get()?.status).toBe("ready");
  });

  it("owns workflow create, failure and delete", () => {
    const db = makeDb();
    const row = createComfyWorkflowFile(db, { name: "Flow", kind: "video", json: "{}" });
    failComfyWorkflowFile(db, row.id, "bad");
    expect(db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, row.id)).get()?.status).toBe(
      "failed",
    );
    expect(deleteComfyWorkflowFile(db, row.id)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// D-004 冻结工作流身份绑定：内容寻址 id、提交冻结、派发前校验、严格解析
// ---------------------------------------------------------------------------

const IMAGE_WORKFLOW_JSON = JSON.stringify({
  "1": { class_type: "CLIPTextEncode", inputs: { text: "prompt" } },
  "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
});

function imageRecipe() {
  return {
    modality: "image",
    mode: "text",
    prompt: { text: "A scenic landscape" },
    inputs: [],
    output: { image: { count: 1, aspect: "16:9", resolution: "1.5K", format: "png" } },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
  } as const;
}

describe("saveOutboundNetworkSettings (D-901)", () => {
  const custom = { scheme: "http" as const, host: "proxy.test", port: 3128, username: "alice" };
  const base = {
    mode: "custom" as const,
    bypass: ["internal.test"],
    remoteMedia: "proxy" as const,
  };

  function storedRow(db: ReturnType<typeof makeDb>) {
    const row = db.$client
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("outbound_network") as { value: string } | undefined;
    return row ? { raw: row.value, parsed: JSON.parse(row.value) } : null;
  }

  it("saving a custom proxy stores only a secret ref in settings and the password in the secret store", () => {
    const db = makeDb();
    const result = saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 0, custom: { ...custom, password: "hunter2-secret" } },
      "u1",
    );
    expect(result.ok).toBe(true);
    const row = storedRow(db)!;
    expect(row.raw).not.toContain("hunter2-secret");
    expect(row.parsed.custom.passwordRef).toBe("secret://network/outbound-proxy%2Fpassword/1");
    expect(row.parsed).toMatchObject({ revision: 1, updatedBy: "u1", mode: "custom" });
    expect(readNetworkSecret(row.parsed.custom.passwordRef)).toBe("hunter2-secret");
    if (!result.ok) return;
    expect(JSON.stringify(result.value)).not.toContain("hunter2-secret");
    expect(result.value.settings.custom).toMatchObject({ passwordSet: true, password: "•••" });
    expect(result.value.settings.revision).toBe(1);
  });

  it("a stale expectedRevision returns version_conflict with the current revision", () => {
    const db = makeDb();
    saveOutboundNetworkSettings(db, { ...base, expectedRevision: 0, custom }, "u1");
    const stale = saveOutboundNetworkSettings(db, { ...base, expectedRevision: 0, custom }, "u1");
    expect(stale).toMatchObject({
      ok: false,
      code: "version_conflict",
      retryable: true,
      details: { currentRevision: 1 },
    });
  });

  it("masked or empty password keeps the saved one, clearPassword removes it", () => {
    const db = makeDb();
    saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 0, custom: { ...custom, password: "first-pass" } },
      "u1",
    );
    const keepMask = saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 1, custom: { ...custom, password: "•••" } },
      "u1",
    );
    expect(keepMask.ok && keepMask.value.settings.custom?.passwordSet).toBe(true);
    const keepEmpty = saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 2, custom: { ...custom, password: "" } },
      "u1",
    );
    expect(keepEmpty.ok && keepEmpty.value.settings.custom?.passwordSet).toBe(true);
    const ref = storedRow(db)!.parsed.custom.passwordRef;
    expect(readNetworkSecret(ref)).toBe("first-pass");

    const cleared = saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 3, custom, clearPassword: true },
      "u1",
    );
    expect(cleared.ok && cleared.value.settings.custom).toMatchObject({
      passwordSet: false,
      password: "",
    });
    expect(storedRow(db)!.parsed.custom.passwordRef).toBeNull();
    expect(readNetworkSecret(ref)).toBeNull();
  });

  it("a new password replaces the old ref and prunes it", () => {
    const db = makeDb();
    saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 0, custom: { ...custom, password: "old-pass" } },
      "u1",
    );
    const oldRef = storedRow(db)!.parsed.custom.passwordRef;
    saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 1, custom: { ...custom, password: "new-pass" } },
      "u1",
    );
    const newRef = storedRow(db)!.parsed.custom.passwordRef;
    expect(newRef).not.toBe(oldRef);
    expect(readNetworkSecret(oldRef)).toBeNull();
    expect(readNetworkSecret(newRef)).toBe("new-pass");
  });

  it("switching to direct keeps the custom fields for later", () => {
    const db = makeDb();
    saveOutboundNetworkSettings(
      db,
      { ...base, expectedRevision: 0, custom: { ...custom, password: "kept-pass" } },
      "u1",
    );
    const direct = saveOutboundNetworkSettings(
      db,
      { ...base, mode: "direct", expectedRevision: 1, custom: null },
      "u1",
    );
    expect(direct.ok && direct.value.settings).toMatchObject({
      mode: "direct",
      custom: { host: "proxy.test", passwordSet: true },
    });
    expect(readNetworkSecret(storedRow(db)!.parsed.custom.passwordRef)).toBe("kept-pass");
  });

  it("rejects invalid input with per-field details and writes nothing", () => {
    const db = makeDb();
    const bad = saveOutboundNetworkSettings(
      db,
      {
        ...base,
        expectedRevision: 0,
        custom: { ...custom, username: "a:b" },
        bypass: ["ok.test", "bad host"],
      },
      "u1",
    );
    expect(bad).toMatchObject({ ok: false, code: "invalid_input", retryable: false });
    expect(JSON.stringify(bad)).toContain("bypass");
    expect(storedRow(db)).toBeNull();
  });

  it("a damaged row is overwritten by a save with expectedRevision 0", () => {
    const db = makeDb();
    db.$client
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
      .run("outbound_network", "{broken");
    const result = saveOutboundNetworkSettings(
      db,
      { ...base, mode: "direct", expectedRevision: 0, custom: null },
      "u1",
    );
    expect(result.ok && result.value.settings.revision).toBe(1);
  });
});

describe("D-004 冻结工作流身份绑定", () => {
  it("内容寻址 id：同 kind/name/json 重导入复用同一行，不产生孤儿引用；内容不同则新 id", () => {
    const db = makeDb();
    const first = createComfyWorkflowFile(db, {
      name: "Image Flow",
      kind: "image",
      json: IMAGE_WORKFLOW_JSON,
    });
    expect(first.id).toBe(comfyWorkflowStableId("image", "Image Flow", IMAGE_WORKFLOW_JSON));

    // 同内容重注册：同一 id、单行、状态回到 adapting 重新走适配。
    failComfyWorkflowFile(db, first.id, "stale");
    const again = createComfyWorkflowFile(db, {
      name: "Image Flow",
      kind: "image",
      json: IMAGE_WORKFLOW_JSON,
    });
    expect(again.id).toBe(first.id);
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(1);
    expect(again.status).toBe("adapting");
    expect(again.errorReason).toBeNull();

    // 内容不同：新 id、第二行 —— 新旧引用互不影响。
    const changed = createComfyWorkflowFile(db, {
      name: "Image Flow",
      kind: "image",
      json: `${IMAGE_WORKFLOW_JSON} `,
    });
    expect(changed.id).not.toBe(first.id);
    expect(db.select().from(comfyApiFiles).all()).toHaveLength(2);
  });

  describe("提交冻结与派发前校验（真实 SQLite + 真实 worker）", () => {
    let db: ReturnType<typeof makeDb>;
    let dataDir = "";
    let threadId = "";
    let submissions = { count: 0 };

    function seedBindingRow() {
      // 20261006：auto 图片配方解析到 studio t2i（configA 文生图已转 legacy），夹具钉同一行。
      db.insert(comfyApiFiles)
        .values({
          id: COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i,
          name: "Image Flow",
          kind: "image",
          json: IMAGE_WORKFLOW_JSON,
          status: "ready",
          createdAt: 1,
        })
        .run();
    }

    function submit(userId = "usr_1", clientRequestId = "d004-submit") {
      const thread = createCreationThread(db, { userId, selection: { kind: "private" } });
      if (!thread.ok) throw new Error("thread setup failed");
      threadId = thread.value.id;
      return createGenerationRequest(db, {
        userId,
        threadId: thread.value.id,
        clientRequestId,
        recipe: imageRecipe(),
        capabilityProfiles: COMFYUI_LOCAL_GENERATION_PROFILES,
        availability: [{ providerId: "comfyui", state: "connected" }],
      });
    }

    beforeEach(() => {
      db = makeDb();
      dataDir = mkdtempSync(join(tmpdir(), "d004-freeze-"));
      process.env.MUVKA_DATA_DIR = dataDir;
      submissions = { count: 0 };
      db.insert(users).values({ id: "usr_1", name: "User", passwordHash: "h", createdAt: 1 }).run();
      db.insert(providerConfigs)
        .values({
          id: "pcf_comfyui",
          providerId: "comfyui",
          userId: null,
          enabled: true,
          inputValues: { baseUrl: "http://workflow.test" },
        })
        .run();
      seedBindingRow();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith("/prompt")) {
            submissions.count += 1;
            return Response.json({ prompt_id: `job-${submissions.count}` });
          }
          if (/\/history\/job-\d+/.test(url)) {
            return Response.json({
              "job-1": {
                status: { status_str: "success" },
                outputs: {
                  "2": { images: [{ filename: "out.png", subfolder: "", type: "output" }] },
                },
              },
            });
          }
          if (url.includes("/view?")) {
            return new Response(new Uint8Array([137, 80, 78, 71]), {
              headers: { "content-type": "image/png" },
            });
          }
          throw new Error(`unexpected fetch ${url}`);
        }),
      );
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      delete process.env.MUVKA_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    });

    function makeTask(requestId: string, attemptId: string) {
      const center = new TaskCenter(db, {
        onTaskChange: ({ task }) => applyTaskTerminalEffects(db, task),
      });
      // scope id 取自线程的 scope，任务投影需要它。
      const threadScopeId = db.select().from(creationScopes).all().at(-1)!.id;
      return center.create(
        creationGenerationTaskInput(
          { id: threadScopeId, kind: "private", projectId: null },
          {
            requestId,
            attemptId,
          },
        ),
      );
    }

    /** 模拟崩溃后恢复重派同一个 attempt：请求回到 accepted、尝试回到 created、槽位回到 placeholder。 */
    function resetForRedispatch(requestId: string, attemptId: string) {
      db.update(generationRequests)
        .set({ state: "accepted" })
        .where(eq(generationRequests.id, requestId))
        .run();
      db.update(generationAttempts)
        .set({ state: "created" })
        .where(eq(generationAttempts.id, attemptId))
        .run();
      db.update(generationRequestOutputs)
        .set({ state: "placeholder", mediaVersionId: null })
        .where(eq(generationRequestOutputs.attemptId, attemptId))
        .run();
    }

    it("提交冻结 workflowId+workflowHash；row 缺失时 typed workflow_missing，不静默换工作流", () => {
      const outcome = submit();
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const attempt = db
        .select()
        .from(generationAttempts)
        .where(eq(generationAttempts.requestId, outcome.requestId))
        .get()!;
      const wire = attempt.wireSummary as Record<string, string>;
      expect(wire.workflowId).toBe(COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i);
      expect(wire.workflowHash).toBe(
        createHash("sha256").update(IMAGE_WORKFLOW_JSON).digest("hex"),
      );

      // 绑定行被删除后：新提交 typed workflow_missing（不静默选最新）。
      deleteComfyWorkflowFile(db, COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i);
      const rejected = submit("usr_1", "d004-missing");
      expect(rejected).toMatchObject({ ok: false, kind: "workflow_missing" });
    });

    it("派发前校验：冻结摘要与行内容不符 → workflow_binding_stale，provider 零调用", async () => {
      const outcome = submit();
      if (!outcome.ok) throw new Error(JSON.stringify(outcome));
      const attemptRow = db
        .select()
        .from(generationAttempts)
        .where(eq(generationAttempts.requestId, outcome.requestId))
        .get()!;
      const center = new TaskCenter(db);
      const task = makeTask(outcome.requestId, attemptRow.id);

      // 内容未变：派发成功，provider 恰好一次提交。
      await runCreationGeneration(db, task);
      expect(submissions.count).toBe(1);

      // 重新注册同 id 不同内容（模拟换绑后的行内容变化）→ 恢复重派被拒。
      db.update(comfyApiFiles)
        .set({ json: `${IMAGE_WORKFLOW_JSON} ` })
        .where(eq(comfyApiFiles.id, COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i))
        .run();
      resetForRedispatch(outcome.requestId, attemptRow.id);
      await expect(runCreationGeneration(db, task)).rejects.toThrow(/workflow_binding_stale/);
      expect(submissions.count).toBe(1);
    });

    it("旧请求兼容：无冻结摘要的 attempt 按行 id 继续执行；id 消失则 typed missing，不 fallback 最新", async () => {
      const outcome = submit();
      if (!outcome.ok) throw new Error(JSON.stringify(outcome));
      const attemptRow = db
        .select()
        .from(generationAttempts)
        .where(eq(generationAttempts.requestId, outcome.requestId))
        .get()!;
      // 模拟旧版本产生的 attempt：wireSummary 无 workflowId/workflowHash。
      const {
        workflowId: _wf,
        workflowHash: _wh,
        ...legacyWire
      } = attemptRow.wireSummary as Record<string, string>;
      void _wf;
      void _wh;
      db.update(generationAttempts)
        .set({ wireSummary: legacyWire })
        .where(eq(generationAttempts.id, attemptRow.id))
        .run();
      const center = new TaskCenter(db);
      const task = makeTask(outcome.requestId, attemptRow.id);

      // 行仍在：旧请求按 id 继续工作（兼容），provider 一次提交。
      await runCreationGeneration(db, task);
      expect(submissions.count).toBe(1);

      // 行消失：typed missing，绝不静默 fallback 到其他行。
      deleteComfyWorkflowFile(db, COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i);
      db.insert(comfyApiFiles)
        .values({
          id: "cwf_other_video_flow",
          name: "Other",
          kind: "image",
          json: '{"9":{"class_type":"CLIPTextEncode","inputs":{"text":"x"}}}',
          status: "ready",
          createdAt: 99,
        })
        .run();
      resetForRedispatch(outcome.requestId, attemptRow.id);
      await expect(runCreationGeneration(db, task)).rejects.toThrow(/workflow_binding_missing/);
      expect(submissions.count).toBe(1);
    });
  });
});
