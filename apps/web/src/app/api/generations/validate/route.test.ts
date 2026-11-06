import { expectInvalidInputDto } from "@/lib/server/invalidInputDto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/api/generations/validate` 的路由级契约测试（任务 T-E05-F02-027，设计来源 D-009/D-017/D-021）。
 *
 * 真实 SQLite（`:memory:`）+ 真实 route，只打桩登录态（`next/headers` 在 vitest 下拿不到请求作用域）。
 * 零落库的证明方式：连续重复调用前后快照每个用户表的行数——预检不允许写任何一行。
 * 两个用户与两个项目只在模块加载时插入一次，用例之间共享这份库；`beforeEach` 只重置登录态。
 */

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

// 首页注册表里没有任何内置模型带已核实参数（设计 R-3），参数校验用例给本地 ComfyUI 定义注入一个带
// 专属参数的视频模型，模型名与下面钉住的 profile 一致；其余定义与查找逻辑保持真实。
const PARAM_MODEL_NAME = "comfyui-minimax-h3-configa-t2v:cwf_9dd4d011930123fe";
vi.mock("@/lib/server/providerDefinitions", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/server/providerDefinitions")>();
  return {
    ...original,
    findVisibleProviderDefinition: (
      ...args: Parameters<typeof original.findVisibleProviderDefinition>
    ) => {
      const def = original.findVisibleProviderDefinition(...args);
      if (!def || def.id !== "comfyui") return def;
      return {
        ...def,
        models: [
          ...def.models,
          {
            kind: "video",
            name: "Param model",
            modelName: PARAM_MODEL_NAME,
            promptFormat: "first_frame",
            parameters: [
              {
                key: "steps",
                wireKey: "num_steps",
                labelKey: "generation.modelParams.steps",
                type: "integer",
                min: 1,
                max: 10,
                step: 1,
                default: 5,
                evidence: { kind: "deployment", ref: "docs/evidence/steps.md" },
              },
              {
                key: "hidden",
                wireKey: "hidden_wire",
                labelKey: "generation.modelParams.hidden",
                type: "boolean",
                default: false,
                evidence: null,
              },
            ],
          },
        ],
      };
    },
  };
});

// route 必须动态载入：mock 工厂闭包引用了下一行的 `db`，静态 import 会在 `db` 初始化前求值它。
const { createDb, runMigrations, projects, users } = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { POST } = await import("./route");
const { createCreationThread } = await import("@/lib/server/dataObjects/creationThreadCommands");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "someone-else", passwordHash: "test-only", createdAt: 2 },
  ])
  .run();
db.insert(projects)
  .values([
    { id: "prj_1", userId: "usr_1", name: "Owned Project", createdAt: 1, updatedAt: 1 },
    { id: "prj_2", userId: "usr_2", name: "Foreign Project", createdAt: 2, updatedAt: 2 },
  ])
  .run();

const VALIDATE_URL = "http://localhost/api/generations/validate";

/** 只开放断言真正关心的两个字段，其余字段固定为下面这份合法默认值。 */
interface VideoRecipeOverrides {
  audioIntent?: "silent" | "native";
  resolution?: string;
}

// 常量名沿用 I2V，取值却是 Config A 的 t2v 图 id：纯文本草稿走这条专用文生视频 workflow。
const COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME = "comfyui-minimax-h3-configa-t2v:cwf_9dd4d011930123fe";

/**
 * 造一份默认合法的视频配方；`768P`/`16:9`/`8s` 都取自本地 H3 Config A 的契约矩阵
 * （`packages/providers/src/productionProfiles.ts`，768P 是原生渲染档，另两档是 480P 预览与 2K 超分）。
 *
 * 这份部署的音画同出是能力本身（`audioOutput: "always"`），所以把 `audioIntent` 改成 `silent`
 * 后，本地注册表里没有任何 profile 能接——同时还会产出 `audio_output_unsupported` 这条字段级冲突。
 */
function videoRecipe(overrides: VideoRecipeOverrides = {}) {
  return {
    modality: "video",
    mode: "text",
    prompt: { text: "黄昏时分的城市天际线延时摄影" },
    inputs: [],
    output: {
      video: {
        durationSec: 8,
        aspect: "16:9",
        resolution: overrides.resolution ?? "768P",
        frameRatePolicy: "provider_native",
        audioIntent: overrides.audioIntent ?? "native",
        format: "mp4",
      },
    },
    controls: { promptEnhancement: false },
    selection: { policy: "auto" },
  };
}

/** 以 JSON 体调用真实 route；参数是 `unknown`，好让畸形结构也能直接塞进来。 */
function post(body: unknown) {
  return POST(
    new Request(VALIDATE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

/** 所有非 `sqlite_%` 表的行数快照（JSON 串，按表名排序），预检前后必须逐字节相同。 */
function tableRowCounts(): string {
  const tables = (
    db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]
  )
    .map((row) => row.name)
    .sort();
  return JSON.stringify(
    tables.map((table) => [
      table,
      (db.$client.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c,
    ]),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.currentUserId.mockResolvedValue("usr_1");
});

describe("POST /api/generations/validate", () => {
  it("validates a legal H3 recipe and projects the local ComfyUI Config A capability", async () => {
    const response = await post({ scope: { kind: "private" }, recipe: videoRecipe() });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      valid: boolean;
      normalizedRecipe: { output: { video: { audioIntent: string } } };
      capabilities: { modelName: string }[];
      automaticAdjustments: unknown[];
    };
    expect(body.valid).toBe(true);
    expect(body.normalizedRecipe.output.video.audioIntent).toBe("native");
    expect(body.capabilities.map((capability) => capability.modelName)).toContain(
      COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
    );
    // D-009：不静默降级——预检不会自己造出任何调整项。
    expect(body.automaticAdjustments).toEqual([]);
  });

  // 20261005 回归：钉选 profile 钉绑的 workflow 行被删后，提交必被 `workflow_missing` 拒掉
  // （D-004 冻结绑定），预检要提前按冲突回答，冲突指向 `selection` 让模型 chip 描边。
  // auto 草稿不受影响——选型归提交时的解析器，预检不替它做决定。
  it("reports workflow_missing for a pinned draft whose comfy workflow row is gone", async () => {
    const pinned = {
      ...videoRecipe(),
      selection: {
        policy: "pinned",
        providerId: "comfyui",
        modelName: COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
      },
    };
    const missing = await post({ scope: { kind: "private" }, recipe: pinned });
    expect(missing.status).toBe(200);
    const missingBody = (await missing.json()) as {
      valid: boolean;
      conflicts: { code: string; path: (string | number)[]; messageKey: string }[];
    };
    expect(missingBody.valid).toBe(false);
    expect(missingBody.conflicts).toEqual([
      {
        code: "workflow_missing",
        path: ["selection"],
        messageKey: "generation.capability.workflow_missing",
      },
    ]);

    // 行登记后同一份草稿立即回到合法——与提交路径共享 `comfyWorkflowRowExists` 的同一结论。
    const { comfyApiFiles } = await import("@muvka/db");
    db.insert(comfyApiFiles)
      .values({
        id: "cwf_9dd4d011930123fe",
        name: "flow-t2v",
        kind: "video",
        json: JSON.stringify({ "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } }),
        status: "ready",
        createdAt: 1,
      })
      .run();
    const present = await post({ scope: { kind: "private" }, recipe: pinned });
    expect(present.status).toBe(200);
    expect(((await present.json()) as { valid: boolean }).valid).toBe(true);
  });

  it("ignores the workflow binding for auto drafts even when no comfy row exists", async () => {
    // fixture 库里没有任何 comfy_api_files 行：auto 草稿照样合法，选型归提交时的解析器。
    const response = await post({ scope: { kind: "private" }, recipe: videoRecipe() });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { valid: boolean }).valid).toBe(true);
  });

  it("aggregates field-level conflicts for a recipe no profile can run", async () => {
    const response = await post({
      scope: { kind: "private" },
      recipe: videoRecipe({ audioIntent: "silent" }),
    });
    // 预检不通过也是对配方的有效回答——回 200，绝不回 422。
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      valid: boolean;
      conflicts: { code: string; path: (string | number)[] }[];
      profileConflicts: { profileRef: string; conflicts: { code: string }[] }[];
      allCapabilities: { modelName: string; modality: string }[];
    };
    expect(body.valid).toBe(false);
    expect(body.conflicts.map((conflict) => conflict.code)).toContain("audio_output_unsupported");
    // 注册表每条 profile 各留一条明细，长度必须等于 COMFYUI_LOCAL_GENERATION_PROFILES
    // （2026-09 能力目录扩容后从 4 涨到 9；写死数字会随目录演进假红）。
    const { CREATION_GENERATION_PROFILE_REGISTRY } = await import(
      "@/lib/server/creationGenerationRegistry"
    );
    expect(body.profileConflicts).toHaveLength(CREATION_GENERATION_PROFILE_REGISTRY.length);
    const h3 = body.profileConflicts.find((entry) =>
      entry.profileRef.startsWith(`comfyui:${COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME}:`),
    );
    expect(h3?.conflicts.map((conflict) => conflict.code)).toContain("audio_output_unsupported");
    const flatKeys = body.conflicts.map(
      (conflict) => `${conflict.code}:${conflict.path.join("/")}`,
    );
    expect(new Set(flatKeys).size).toBe(flatKeys.length);
    // D-009：不合法分支同样带真实能力矩阵，规格栏才能从一份非法的默认草稿里启动。
    expect(body.allCapabilities.map((capability) => capability.modelName)).toContain(
      COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
    );
    expect(body.allCapabilities.some((capability) => capability.modality === "video")).toBe(true);
    expect(body.allCapabilities.some((capability) => capability.modality === "image")).toBe(true);
  });

  it("leaves zero persisted rows when the same request is replayed", async () => {
    const thread = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
    });
    expect(thread.ok).toBe(true);
    const threadId = thread.ok ? thread.value.id : "";

    // 三种作用域各一份（带线程的合法配方、非法配方、项目作用域），每份跑两轮，
    // 覆盖「合法分支 + 非法分支 + 项目守卫」都不会留下行。
    const requestBodies = [
      { scope: { kind: "private" }, threadId, recipe: videoRecipe() },
      { scope: { kind: "private" }, recipe: videoRecipe({ audioIntent: "silent" }) },
      { scope: { kind: "project", projectId: "prj_1" }, recipe: videoRecipe() },
    ];

    const before = tableRowCounts();
    for (let round = 0; round < 2; round++) {
      for (const body of requestBodies) {
        const response = await post(body);
        expect(response.status).toBe(200);
      }
    }
    expect(tableRowCounts()).toBe(before);
  });

  it("answers structurally incomplete drafts with the capability matrix, envelopes with 400", async () => {
    // D-009：未知 mode 或空 prompt 属于「草稿还没填完」，返回 200 + `recipe_incomplete` 加整张矩阵，
    // 让规格栏先能启动；只有非对象才是畸形请求。
    for (const draft of [
      { ...videoRecipe(), mode: "teleport" },
      { ...videoRecipe(), prompt: { text: "" } },
    ]) {
      const response = await post({ scope: { kind: "private" }, recipe: draft });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        valid: boolean;
        conflicts: { code: string }[];
        allCapabilities: { modelName: string }[];
      };
      expect(body.valid).toBe(false);
      expect(body.conflicts[0]?.code).toBe("recipe_incomplete");
      expect(body.allCapabilities.map((capability) => capability.modelName)).toContain(
        COMFYUI_H3_CONFIG_A_I2V_MODEL_NAME,
      );
    }

    // 字符串不是对象：畸形输入走 400 `invalid_recipe`，不是 200 的草稿分支。
    const notAnObject = await post({ scope: { kind: "private" }, recipe: "video please" });
    expect(notAnObject.status).toBe(400);
    expect(await notAnObject.json()).toEqual({ error: "invalid_recipe" });
  });

  it("rejects malformed envelopes with invalid_input, including forged ownership", async () => {
    const missingScope = await post({ recipe: videoRecipe() });
    expect(missingScope.status).toBe(400);
    expectInvalidInputDto(await missingScope.json(), ["scope"]);

    // `scopeId` 是提交时由服务端生成的值，body schema 是 strict：带上来会命中 `Unrecognized key`。
    const forged = await post({
      scope: { kind: "private" },
      scopeId: "scs_forge",
      recipe: videoRecipe(),
    });
    expect(forged.status).toBe(400);
    expectInvalidInputDto(await forged.json(), ["Unrecognized key"]);
  });

  it("reads foreign or missing projects and invisible threads as not found", async () => {
    // `prj_2` 属于 usr_2，`prj_missing` 根本不存在：两种都折叠成 404，不泄露项目是否存在。
    const foreignProject = await post({
      scope: { kind: "project", projectId: "prj_2" },
      recipe: videoRecipe(),
    });
    expect(foreignProject.status).toBe(404);
    const missingProject = await post({
      scope: { kind: "project", projectId: "prj_missing" },
      recipe: videoRecipe(),
    });
    expect(missingProject.status).toBe(404);

    const thread = createCreationThread(db, {
      userId: "usr_1",
      selection: { kind: "private" },
    });
    const threadId = thread.ok ? thread.value.id : "";
    // 换成另一个用户再拿同一个线程 id：线程存在但不可见，仍然 404。
    mocks.currentUserId.mockResolvedValue("usr_2");
    const foreignThread = await post({
      scope: { kind: "private" },
      threadId,
      recipe: videoRecipe(),
    });
    expect(foreignThread.status).toBe(404);
    expect(await foreignThread.json()).toEqual({ error: "not_found" });
  });

  it("returns 401 without a session", async () => {
    mocks.currentUserId.mockResolvedValue(null);
    const response = await post({ scope: { kind: "private" }, recipe: videoRecipe() });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
  });

  describe("模型专属参数", () => {
    const pinned = (modelParameters: Record<string, unknown>) => ({
      ...videoRecipe(),
      selection: { policy: "pinned", providerId: "comfyui", modelName: PARAM_MODEL_NAME },
      modelParameters,
    });

    it("钉住模型带未声明参数返回 model_parameter_unknown", async () => {
      const response = await post({ scope: { kind: "private" }, recipe: pinned({ bogus: 1 }) });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        valid: boolean;
        conflicts: { code: string; path: (string | number)[] }[];
      };
      expect(body.valid).toBe(false);
      expect(body.conflicts).toContainEqual(
        expect.objectContaining({
          code: "model_parameter_unknown",
          path: ["modelParameters", "bogus"],
        }),
      );
    });

    it("证据为 null 的规格与未声明同码，不暴露存在", async () => {
      const response = await post({ scope: { kind: "private" }, recipe: pinned({ hidden: true }) });
      const body = (await response.json()) as { conflicts: { code: string }[] };
      expect(body.conflicts.map((conflict) => conflict.code)).toContain("model_parameter_unknown");
    });

    it("值越界返回 model_parameter_invalid_value 且 allowed 为区间", async () => {
      const response = await post({ scope: { kind: "private" }, recipe: pinned({ steps: 99 }) });
      const body = (await response.json()) as {
        valid: boolean;
        conflicts: { code: string; actual?: number; allowed?: number[] }[];
      };
      expect(body.valid).toBe(false);
      expect(body.conflicts).toContainEqual(
        expect.objectContaining({
          code: "model_parameter_invalid_value",
          actual: 99,
          allowed: [1, 10],
        }),
      );
    });

    it("合法取值仍按原响应形状通过", async () => {
      // 本用例的 workflow 行在前一用例之外已登记；缺行时先补，保证只验证参数。
      const { comfyApiFiles } = await import("@muvka/db");
      db.insert(comfyApiFiles)
        .values({
          id: "cwf_9dd4d011930123fe",
          name: "flow-t2v",
          kind: "video",
          json: JSON.stringify({ "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } }),
          status: "ready",
          createdAt: 1,
        })
        .onConflictDoNothing()
        .run();
      const response = await post({ scope: { kind: "private" }, recipe: pinned({ steps: 7 }) });
      const body = (await response.json()) as { valid: boolean; automaticAdjustments: unknown[] };
      expect(body.valid).toBe(true);
      expect(body.automaticAdjustments).toEqual([]);
    });
  });
});
