import { join } from "node:path";
import {
  assets,
  createDb,
  mediaAssetVersions,
  mediaCandidates,
  personalProviderDefinitions,
  projects,
  providerConfigs,
  runMigrations,
  users,
} from "@muvka/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@muvka/providers";
import {
  type PersonalProviderDefinitionInput,
  PersonalProviderDefinitionInputSchema,
  buildPersonalProviderDefinition,
} from "@muvka/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const STUDIO_T2I = `comfyui::comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`;
const STUDIO_REF1 = `comfyui::comfyui-studio-image-ref1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1}`;
// 个人连接的图片模型：设置表单不暴露参考能力字段，schema 因此只声明 `text`（真实失败现场同形）。
const TEXT_ONLY_MODEL = "personal_fire::doubao-seedream-5.0-pro";

const state = vi.hoisted(() => ({
  db: null as unknown,
  authorized: true,
  created: [] as Record<string, unknown>[],
  transitions: [] as unknown[][],
  nextTask: 0,
  defaultModel: "provider::image-model",
}));

vi.mock("@/lib/server/context", () => ({
  serverContext: () => ({
    db: state.db,
    taskCenter: {
      createOrReuseActive: (input: Record<string, unknown>) => {
        state.created.push(input);
        state.nextTask += 1;
        return { task: { id: `task-${state.nextTask}` }, reused: false };
      },
    },
  }),
}));
vi.mock("@/lib/server/guard", () => ({
  requireProject: async () => (state.authorized ? { id: "project", userId: "user" } : null),
}));
vi.mock("@/lib/server/defaultModels", () => ({
  defaultModelRefForKind: () => state.defaultModel,
}));
vi.mock("@/lib/server/taskCreationPolicy", () => ({ assertTaskEntrypoint: vi.fn() }));
vi.mock("@/lib/server/dataObjects/generationStateTransitions", () => ({
  transitionAssetGeneration: (...args: unknown[]) => {
    state.transitions.push(args);
    return { ok: true, value: {} };
  },
}));

import { POST } from "./route";

function visualSpec(name: string) {
  return {
    visualSpec: {
      version: 1 as const,
      kind: "character" as const,
      canonicalName: name,
      aliases: [],
      sourceRefs: [],
      lockedFields: [],
      negativeTraits: [],
      immutableTraits: ["silver hair"],
      defaultCostume: ["navy coat"],
      signatureMarks: [],
    },
  };
}

function setupDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(
      __dirname,
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "..",
      "packages",
      "db",
      "drizzle",
    ),
  );
  db.insert(users)
    .values({ id: "user", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "project", userId: "user", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(assets)
    .values([
      {
        id: "initial",
        projectId: "project",
        type: "character",
        name: "Initial",
        structured: visualSpec("Initial"),
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "canonical",
        projectId: "project",
        type: "character",
        name: "Canonical",
        structured: visualSpec("Canonical"),
        generatedImagePath: "images/canonical.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "invalid",
        projectId: "project",
        type: "character",
        name: "Missing visual spec",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(mediaAssetVersions)
    .values({
      id: "media-canonical",
      ownerUserId: "user",
      dataRef: "images/canonical.png",
      sha256: "sha-canonical",
      byteLength: 99,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
  db.insert(mediaCandidates)
    .values({
      id: "candidate-current",
      projectId: "project",
      targetKind: "asset",
      targetId: "canonical",
      mediaKind: "image",
      filePath: "images/canonical.png",
      state: "succeeded",
      selected: true,
      createdAt: 1,
      selectedAt: 1,
    })
    .run();
  return db;
}

function request(body: unknown) {
  return new Request("http://localhost/api/projects/project/assets/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** 造一个已启用的个人图像连接：图片模型只声明 `text`，没有参考位。 */
function connectTextOnlyImageModel(db: ReturnType<typeof setupDb>) {
  const input: PersonalProviderDefinitionInput = PersonalProviderDefinitionInputSchema.parse({
    name: "火山agent",
    capabilities: ["image"],
    transport: "openai_image",
    models: [{ kind: "image", modelName: "doubao-seedream-5.0-pro" }],
  });
  db.insert(personalProviderDefinitions)
    .values({
      id: "personal_fire",
      userId: "user",
      definition: buildPersonalProviderDefinition(input, "personal_fire") as unknown as Record<
        string,
        unknown
      >,
      capabilities: input.capabilities,
      revision: 1,
      requestId: "req-personal-fire",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_personal_fire",
      providerId: "personal_fire",
      userId: "user",
      enabled: true,
      inputValues: { apiKey: "k", baseUrl: "https://ark.example.test/api/v3" },
      enabledModels: [],
    })
    .run();
}

const context = { params: Promise.resolve({ projectId: "project" }) };

describe("asset generation continuity admission route", () => {
  beforeEach(() => {
    state.db = setupDb();
    state.authorized = true;
    state.created = [];
    state.transitions = [];
    state.nextTask = 0;
    state.defaultModel = "provider::image-model";
  });

  it("默认是 studio 模型时，有选中图的资产重生成路由到单参考档，无图资产走文生图", async () => {
    state.defaultModel = STUDIO_T2I;
    const response = await POST(
      request({ assetIds: ["canonical", "initial"], confirmed: true }),
      context,
    );
    expect(response.status).toBe(200);
    const modelByAsset = Object.fromEntries(
      state.created.map((task) => [
        (task.relatedObject as { id: string }).id,
        task.model as string,
      ]),
    );
    expect(modelByAsset).toEqual({ canonical: STUDIO_REF1, initial: STUDIO_T2I });
  });

  // 回归：docs/fixlog/2026-10-20-连贯性警告明细与重复确认.md。
  it("regression: API 返回完整原因，确认后同一资产再次提交不再要求确认（2026-10-20）", async () => {
    state.defaultModel = STUDIO_T2I;
    const first = await POST(request({ assetIds: ["canonical"] }), context);
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({
      error: "continuity_confirmation_required",
      details: { confirmationWarnings: [expect.objectContaining({ code: "unverifiable_legacy" })] },
    });
    expect(state.created).toHaveLength(0);
    expect(
      (await POST(request({ assetIds: ["canonical"], confirmed: true }), context)).status,
    ).toBe(200);
    expect((await POST(request({ assetIds: ["canonical"] }), context)).status).toBe(200);
    expect(state.created).toHaveLength(2);
  });

  it("keeps legacy request bodies and defaults no-image targets to initial", async () => {
    const response = await POST(request({ assetIds: ["initial"] }), context);
    expect(response.status).toBe(200);
    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({
      payload: {
        promptMode: "reuse",
        assetGenerationPlan: {
          mode: "initial",
          manifest: { materials: [{ modality: "text", required: true }] },
        },
      },
    });
  });

  it("defaults a selected canonical image to preserve and keeps promptMode orthogonal", async () => {
    const response = await POST(
      request({ assetIds: ["canonical"], promptMode: "regenerate", confirmed: true }),
      context,
    );
    expect(response.status).toBe(200);
    expect(state.created[0]).toMatchObject({
      payload: {
        promptMode: "regenerate",
        assetGenerationPlan: {
          mode: "preserve_identity",
          manifest: {
            materials: [
              {
                candidateId: "candidate-current",
                contentHash: "sha-canonical",
                semanticRole: "identity",
              },
            ],
          },
        },
      },
    });
  });

  it("requires strict confirmation for replace_identity", async () => {
    const unconfirmed = await POST(
      request({
        assetIds: ["canonical"],
        generationMode: "replace_identity",
        expectedSelectedCandidateId: "candidate-current",
      }),
      context,
    );
    expect(unconfirmed.status).toBe(409);
    await expect(unconfirmed.json()).resolves.toMatchObject({
      error: "continuity_confirmation_required",
      code: "continuity_confirmation_required",
      details: { identityPolicyFailure: "replace_confirmation_required" },
    });
    expect(state.created).toHaveLength(0);

    const stringConfirmation = await POST(
      request({
        assetIds: ["canonical"],
        generationMode: "replace_identity",
        expectedSelectedCandidateId: "candidate-current",
        confirmed: "true",
      }),
      context,
    );
    expect(stringConfirmation.status).toBe(400);
    expect(state.created).toHaveLength(0);

    const confirmed = await POST(
      request({
        assetIds: ["canonical"],
        generationMode: "replace_identity",
        expectedSelectedCandidateId: "candidate-current",
        confirmed: true,
      }),
      context,
    );
    expect(confirmed.status).toBe(200);
    expect(state.created[0]).toMatchObject({
      payload: { assetGenerationPlan: { mode: "replace_identity" } },
    });
  });

  it("rejects a stale optimistic selection before task creation", async () => {
    const response = await POST(
      request({
        assetIds: ["canonical"],
        generationMode: "replace_identity",
        expectedSelectedCandidateId: "candidate-old",
        confirmed: true,
      }),
      context,
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "continuity_confirmation_required",
      details: { identityPolicyFailure: "selected_candidate_changed" },
    });
    expect(state.created).toHaveLength(0);
    expect(state.transitions).toHaveLength(0);
  });

  it("批内 1 个准入失败时其余资产照常建任务，失败进 failures 并带资产名", async () => {
    const response = await POST(request({ assetIds: ["initial", "invalid"] }), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.createdTaskIds).toHaveLength(1);
    expect(body.failures).toHaveLength(1);
    expect(body.failures[0]).toMatchObject({
      assetId: "invalid",
      targetId: "invalid",
      name: "Missing visual spec",
      code: "continuity_confirmation_required",
      details: { identityPolicyFailure: "visual_spec_unavailable" },
    });
    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({ relatedObject: { kind: "asset", id: "initial" } });
    expect(state.transitions).toHaveLength(1);
  });

  it("整批都不可生成时才 409，失败体仍带逐资产 failures", async () => {
    const response = await POST(request({ assetIds: ["invalid"] }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "continuity_confirmation_required",
      details: { identityPolicyFailure: "visual_spec_unavailable" },
      targetId: "invalid",
      failures: [{ assetId: "invalid", name: "Missing visual spec" }],
    });
    expect(state.created).toHaveLength(0);
    expect(state.transitions).toHaveLength(0);
  });

  it("preserves project authorization and rejects foreign ids as a whole", async () => {
    state.authorized = false;
    const denied = await POST(request({ assetIds: ["initial"] }), context);
    expect(denied.status).toBe(404);
    expect(state.created).toHaveLength(0);

    state.authorized = true;
    const missing = await POST(request({ assetIds: ["initial", "foreign-id"] }), context);
    expect(missing.status).toBe(404);
    expect(state.created).toHaveLength(0);
  });

  // 2026-10-12 图片参考容量准入（docs/designs/2026-10-12-图片参考容量准入.md D-002 / D-004）：
  // 模型声明没有参考位而目标有参考需求时，必须在建任务前拒绝——真实现场是个人连接
  // 「火山agent」的文字模型配已有选中图的资产，任务建了才失败，重试无用。
  it("默认模型没有参考位时在建任务前拒绝，不留下注定失败的任务", async () => {
    connectTextOnlyImageModel(state.db as ReturnType<typeof setupDb>);
    state.defaultModel = TEXT_ONLY_MODEL;

    const response = await POST(request({ assetIds: ["canonical"], confirmed: true }), context);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "reference_mode_not_declared",
      code: "reference_mode_not_declared",
      targetId: "canonical",
      referenceCount: 1,
      max: 0,
    });
    expect(state.created).toHaveLength(0);
    expect(state.transitions).toHaveLength(0);
  });

  it("同一模型对没有选中图的资产照常出图（无参考需求）", async () => {
    connectTextOnlyImageModel(state.db as ReturnType<typeof setupDb>);
    state.defaultModel = TEXT_ONLY_MODEL;

    const response = await POST(request({ assetIds: ["initial"] }), context);
    expect(response.status).toBe(200);
    expect(state.created).toHaveLength(1);
    expect(state.created[0]).toMatchObject({
      model: TEXT_ONLY_MODEL,
      payload: { assetGenerationPlan: { mode: "initial" } },
    });
  });

  it("显式选中没有参考位的模型时同样在建任务前拒绝", async () => {
    connectTextOnlyImageModel(state.db as ReturnType<typeof setupDb>);
    state.defaultModel = STUDIO_T2I;

    const response = await POST(
      request({ assetIds: ["canonical"], confirmed: true, model: TEXT_ONLY_MODEL }),
      context,
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "reference_mode_not_declared" });
    expect(state.created).toHaveLength(0);
  });

  // 2026-10-09 族选档（docs/designs/2026-10-09-资产清单图片模型选择.md D-005）：工具条传族 ref，
  // 路由按各资产参考数落具体档后再冻结任务，worker 不见裸族名。
  it("显式族 ref 按资产参考数落具体档：1 参考资产 → ref1，无图资产 → t2i", async () => {
    const response = await POST(
      request({
        assetIds: ["canonical", "initial"],
        confirmed: true,
        model: "comfyui::comfyui-studio-image",
      }),
      context,
    );
    expect(response.status).toBe(200);
    const modelByAsset = Object.fromEntries(
      state.created.map((task) => [
        (task.relatedObject as { id: string }).id,
        task.model as string,
      ]),
    );
    expect(modelByAsset).toEqual({ canonical: STUDIO_REF1, initial: STUDIO_T2I });
  });
});
