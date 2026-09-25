import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
} from "@markartland/db";
import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  COMFYUI_LOCAL_WORKFLOW_IDS,
} from "@markartland/providers";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { TaskCenter } from "@markartland/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hydrateProviderConfig } from "../secrets";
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
  failComfyWorkflowFile,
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
    "regression: 修改连接后旧检测失效，调度配置保留检测（2026-09-11，%s）",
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
      upsertProviderConfig(db, provider, { enabled: true }, owner);
      expect(db.select().from(providerConfigs).get()).toMatchObject({
        lastTestOk: null,
        lastTestAt: null,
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
    // Three independent rows — one per tier/owner — not one row overwritten by the next call.
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([null, "usr_a", "usr_b"]));

    // D5: admin's system-tier view (isNull(userId)) never surfaces a personal row.
    const systemRows = db
      .select()
      .from(providerConfigs)
      .where(and(eq(providerConfigs.providerId, provider.id), isNull(providerConfigs.userId)))
      .all();
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.userId).toBeNull();

    // D7: deleting one user's personal row never touches another user's or the system's.
    deleteProviderConfig(db, provider.id, "usr_a");
    const remaining = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .all();
    expect(remaining.map((r) => r.userId).sort()).toEqual([null, "usr_b"].sort());

    // Deleting again (already gone) is a no-op, not an error.
    expect(() => deleteProviderConfig(db, provider.id, "usr_a")).not.toThrow();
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

    // A complete save lands, and re-saving just the base URL passes because the
    // stored key is merged back in before the required check.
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

    // Unrelated save (model list) must not void the verdict.
    upsertProviderConfig(db, provider, { enabledModels: ["m1"] });
    expect(row().lastTestOk).toBe(true);

    // Re-saving the same values must not void it either.
    upsertProviderConfig(db, provider, { inputValues: { apiKey: "k1" } });
    expect(row().lastTestOk).toBe(true);

    // A credential change does — even though the stored ref shape is identical.
    upsertProviderConfig(db, provider, { inputValues: { apiKey: "k2" } });
    expect(row().lastTestAt).toBeNull();
    expect(row().lastTestOk).toBeNull();
  });

  it("applies explicit clearKeys even when a draft re-submits the masked value (D-003)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "k1", baseUrl: "https://a.test/v1" },
    });
    // Clearing the key while a stale draft still carries the masked marker.
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "•••" },
      clearKeys: ["apiKey"],
    });
    const row = db.select().from(providerConfigs).get()!;
    expect(row.inputValues.apiKey).toBeUndefined();
    expect(row.inputValues.baseUrl).toBe("https://a.test/v1");
    expect(row.lastTestOk).toBeNull();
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
    output: { image: { count: 1, aspect: "16:9", resolution: "768P", format: "png" } },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
  } as const;
}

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
      db.insert(comfyApiFiles)
        .values({
          id: COMFYUI_LOCAL_WORKFLOW_IDS.image,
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
      process.env.MARKARTLAND_DATA_DIR = dataDir;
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
      delete process.env.MARKARTLAND_DATA_DIR;
      rmSync(dataDir, { recursive: true, force: true });
    });

    function makeTask(requestId: string, attemptId: string) {
      const center = new TaskCenter(db, {
        onTaskChange: ({ task }) => applyTaskTerminalEffects(db, task),
      });
      // scope id comes from the thread's scope; resolve it for the projection.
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

    /** Simulate the recovery re-dispatch of the same attempt after a crash:
     * request back to accepted, attempt back to created, slot to placeholder. */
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
      expect(wire.workflowId).toBe(COMFYUI_LOCAL_WORKFLOW_IDS.image);
      expect(wire.workflowHash).toBe(
        createHash("sha256").update(IMAGE_WORKFLOW_JSON).digest("hex"),
      );

      // 绑定行被删除后：新提交 typed workflow_missing（不静默选最新）。
      deleteComfyWorkflowFile(db, COMFYUI_LOCAL_WORKFLOW_IDS.image);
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
        .where(eq(comfyApiFiles.id, COMFYUI_LOCAL_WORKFLOW_IDS.image))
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
      deleteComfyWorkflowFile(db, COMFYUI_LOCAL_WORKFLOW_IDS.image);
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
