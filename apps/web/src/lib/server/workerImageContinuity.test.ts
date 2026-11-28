/**
 * 图片 worker 的连续性清单与生成后视觉门选片测试。
 *
 * 守护的契约：提交前按编译出的载体清单发送角色/场景/道具参考图，并把同一组 ref 冻结进候选快照；缺 hash、
 * 超出参考图容量都在提交前失败（provider 收不到请求）；视觉门没过只落未选中的候选并保留原选中，门通过才
 * 替换规范图；视觉能力不可用时首图保持未选中，等人工确认再提升。
 * fixture 说明：provider 传输层由 `fakeFetch` 记录请求并返回固定图片字节，不发真实请求；Data Root 指向
 * 临时目录，`afterAll` 清理；`CHARACTER_VISUAL_SPEC` 等是视觉门输入的最小样例。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assets,
  comfyApiFiles,
  createDb,
  deliveryGateRuns,
  mediaAssetVersions,
  mediaCandidates,
  modelBindings,
  projects,
  providerConfigs,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  tasks,
  users,
} from "@muvka/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@muvka/providers";
import { TaskCenter, type TaskRow } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planAssetGeneration } from "./assetGenerationPolicy";
import * as comfyClient from "./comfyClient";
import type {
  ContinuityFrameObservation,
  ContinuityVisionAnalyzer,
} from "./continuityQualityEvaluator";
import * as llm from "./llm";
import { selectMediaCandidate } from "./mediaCandidates";
import { encodeModelRef } from "./modelRef";
import { retryTaskWithCurrentModel } from "./taskRetry";
import { runImageGeneration } from "./workers";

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

const fakeProvider = {
  failDownload: false,
  requests: [] as Array<{ url: string; method: string; body: Record<string, unknown> | null }>,
};

async function fakeFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  fakeProvider.requests.push({ url, method, body });
  if (method === "POST" && url.endsWith("/v1/images/generations")) {
    return Response.json({ id: "image-job" });
  }
  if (method === "GET" && url.includes("/tasks/")) {
    return Response.json({
      status: "succeeded",
      url: "http://fake.provider.test/files/result.png",
    });
  }
  if (url.endsWith("/files/result.png")) {
    if (fakeProvider.failDownload) return new Response("download unavailable", { status: 503 });
    return new Response(new Uint8Array([1, 2, 3]), {
      headers: { "content-type": "image/png" },
    });
  }
  return new Response("not found", { status: 404 });
}

vi.mock("./outboundPolicy", () => ({
  providerPolicyFetch: (url: string, init?: RequestInit) => fakeFetch(String(url), init),
  fetchWithOutboundPolicy: (url: string, init?: RequestInit & { purpose?: string }) =>
    fakeFetch(String(url), init),
}));

const dataRoot = mkdtempSync(join(tmpdir(), "worker-image-continuity-"));
const previousDataRoot = process.env.MUVKA_DATA_DIR;

beforeAll(() => {
  process.env.MUVKA_DATA_DIR = dataRoot;
});

afterAll(() => {
  if (previousDataRoot === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataRoot;
  rmSync(dataRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fakeProvider.requests = [];
  fakeProvider.failDownload = false;
});

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Continuity",
      videoRatio: "16:9",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values({
      id: "pcf_image",
      providerId: "generic-image",
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "personal-key", baseUrl: "http://fake.provider.test" },
      enabledModels: [],
    })
    .run();
  return db;
}

function task(
  targetId: string,
  payload: Record<string, unknown> = {},
  model = encodeModelRef("generic-image", "default"),
): TaskRow {
  return {
    id: `task_${targetId}`,
    projectId: "prj_1",
    type: "storyboard_image_generation",
    state: "running",
    payload,
    relatedObject: { kind: "storyboard", id: targetId },
    model,
    description: "image",
    createdAt: 1,
  } as unknown as TaskRow;
}

function addMedia(db: ReturnType<typeof makeDb>, id: string, dataRef: string) {
  db.insert(mediaAssetVersions)
    .values({
      id: `media_${id}`,
      ownerUserId: "usr_1",
      dataRef,
      sha256: `sha256_${id}`,
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
}

function submitBody() {
  return fakeProvider.requests.find(
    (request) => request.method === "POST" && request.url.endsWith("/v1/images/generations"),
  )?.body;
}

describe("regression: Studio 图片任务在出图前报 prompt_target_profile_missing（2026-11-28）", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["asset", "storyboard"] as const)(
    "新建资产、重试分镜均按任务选定的工作流出图：%s",
    async (kind) => {
      const db = makeDb();
      const projectId = "prj_1";
      db.update(projects)
        .set({ artStyle: "2d_flat_design" })
        .where(eq(projects.id, projectId))
        .run();
      const textToImageModel = "comfyui-studio-image-t2i";
      const composeModel = "comfyui-studio-image-compose1";
      const defaultPin = `${textToImageModel}:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`;
      const selectedModel = kind === "asset" ? textToImageModel : composeModel;
      const workflowId =
        kind === "asset"
          ? COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i
          : COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1;
      const ref = encodeModelRef("comfyui", `${selectedModel}:${workflowId}`);
      db.insert(providerConfigs)
        .values([
          {
            id: "pc_comfy",
            providerId: "comfyui",
            userId: "usr_1",
            enabled: true,
            inputValues: { baseUrl: "http://fake.provider.test" },
            enabledModels: [],
          },
          {
            id: "pc_text",
            providerId: "openai-compatible",
            userId: "usr_1",
            enabled: true,
            inputValues: { apiKey: "test", baseUrl: "http://text.test" },
            enabledModels: ["custom"],
          },
        ])
        .run();
      db.insert(modelBindings)
        .values({
          id: "bnd_image",
          kind: "image",
          slot: "default",
          providerId: "comfyui",
          modelName: defaultPin,
        })
        .run();
      const graph = JSON.stringify({ title: selectedModel });
      db.insert(comfyApiFiles)
        .values({ id: workflowId, name: selectedModel, kind: "image", json: graph, createdAt: 1 })
        .run();
      const targetId = kind === "asset" ? "prop" : "shot_gate";
      if (kind === "asset") {
        db.insert(assets)
          .values({
            id: targetId,
            projectId,
            type: "prop",
            name: "断刀",
            description: "刀尖断裂",
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
      } else {
        seedGatedStoryboard(db, null);
        db.insert(scriptEpisodes)
          .values({
            id: "episode",
            projectId,
            episode: 1,
            name: "第一集",
            content: "雨中进站",
            createdAt: 1,
            updatedAt: 1,
          })
          .run();
        db.update(storyboards)
          .set({ scriptEpisodeId: "episode", videoDesc: { visual: "车站入口" } })
          .where(eq(storyboards.id, targetId))
          .run();
      }

      const call = vi.fn().mockResolvedValue({
        text: kind === "asset" ? "磨损的刀柄上缠着麻绳。" : "@图1 走进雨中的车站。",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
      });
      vi.spyOn(llm, "buildRecordingLlmClient").mockReturnValue({ call });
      const submit = vi
        .spyOn(comfyClient, "runComfyJob")
        .mockResolvedValue("http://fake.provider.test/files/result.png");
      const center = new TaskCenter(db);
      const type = kind === "asset" ? "asset_image_generation" : "storyboard_image_generation";
      center.registerWorker(type, (task) => runImageGeneration(db, task, kind));
      const row = center.create({
        projectId,
        type,
        relatedObject: { kind, id: targetId },
        model: ref,
        payload: { promptMode: "regenerate" },
      });
      if (kind === "storyboard") {
        db.update(tasks)
          .set({ state: "failed", failureReason: "[prompt_target_profile_missing]" })
          .where(eq(tasks.id, row.id))
          .run();
        expect(retryTaskWithCurrentModel(db, center, row.id)).toMatchObject({
          state: "pending",
          model: ref,
          retryCount: 1,
        });
      }
      await center.tick();
      expect(center.get(row.id)).toMatchObject({ state: "succeeded", failureReason: null });
      expect(call).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "openai-compatible::custom",
          system: expect.stringContaining(`"modelName":"${selectedModel}"`),
        }),
      );
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[1]).toBe(graph);
      expect(db.select().from(mediaCandidates).all()).toEqual([
        expect.objectContaining({ state: "succeeded", model: selectedModel, targetId }),
      ]);
    },
  );
});

describe("image worker continuity manifest", () => {
  it("sends character, scene and prop selected by the compiled carrier and freezes the same refs", async () => {
    const db = makeDb();
    const refs = [
      ["scene", "scene", "https://assets.test/scene.png"],
      ["character", "hero", "https://assets.test/hero.png"],
      ["prop", "key", "https://assets.test/key.png"],
    ] as const;
    db.insert(assets)
      .values(
        refs.map(([type, id, generatedImagePath]) => ({
          id,
          projectId: "prj_1",
          type,
          name: id,
          generatedImagePath,
          sheetConfirmedImagePath: generatedImagePath,
          createdAt: 1,
          updatedAt: 1,
        })),
      )
      .run();
    for (const [, id, path] of refs) addMedia(db, id, path);
    db.insert(storyboards)
      .values({
        id: "shot_1",
        projectId: "prj_1",
        order: 0,
        visualPrompt: "Hero enters the scene and picks up the key",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values(
        refs.map(([, assetId], order) => ({
          id: `join_${assetId}`,
          projectId: "prj_1",
          storyboardId: "shot_1",
          assetId,
          assetKind: "asset",
          order,
        })),
      )
      .run();

    await runImageGeneration(db, task("shot_1"), "storyboard");

    // 必需视觉参考限 2 个（场景 + 主角色）；道具只作文字提及，不发图、不进快照。
    expect(submitBody()?.images).toEqual([
      "https://assets.test/scene.png",
      "https://assets.test/hero.png",
    ]);
    const candidate = db.select().from(mediaCandidates).get()!;
    expect(candidate.inputFingerprint).toBeTruthy();
    const frozen = JSON.parse(candidate.generationSnapshotRef ?? "{}") as Record<string, unknown>;
    expect(frozen.canonicalHash).toBe(candidate.inputFingerprint);
    expect(
      (frozen.references as Array<Record<string, unknown>>).map((ref) => ref.semanticRole),
    ).toEqual(["scene", "identity"]);
    expect(frozen.projectionDiagnostics).toEqual([
      expect.objectContaining({ code: "semantic_role_projected", semanticRole: "scene" }),
      expect.objectContaining({ code: "text_material_not_transportable", semanticRole: "prop" }),
    ]);
  });

  it("records a regenerated canonical asset as unselected without overwriting the current image", async () => {
    const db = makeDb();
    const current = "https://assets.test/current.png";
    const structured = {
      visualSpec: {
        version: 1,
        kind: "character",
        canonicalName: "Hero",
        aliases: [],
        sourceRefs: [],
        face: "oval face",
        immutableTraits: ["silver ear cuff"],
      },
    };
    db.insert(assets)
      .values({
        id: "hero",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        prompt: "character turnaround",
        structured,
        generatedImagePath: current,
        sheetConfirmedImagePath: current,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    addMedia(db, "hero", current);
    const plan = planAssetGeneration({
      asset: { id: "hero", type: "character", structured },
      canonicalImage: { candidateId: null, contentHash: "sha256_hero" },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    await runImageGeneration(db, task("hero", { assetGenerationPlan: plan.value }), "asset");

    expect(db.select().from(assets).where(eq(assets.id, "hero")).get()?.generatedImagePath).toBe(
      current,
    );
    const candidates = db.select().from(mediaCandidates).all();
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ selected: false, inputFingerprint: expect.any(String) });
    expect(submitBody()?.images).toEqual([current]);
  });

  // 2026-10-12 图片参考容量准入（docs/designs/2026-10-12-图片参考容量准入.md D-005）：
  // 载体规划失败只抛码时，界面分不清「模型没有参考位」和「参考图超容量」。失败原因必须带
  // 英文说明与判定详情里可机读的拒绝原因，诊断码才能分叉到「换模型」那条白话。
  it("fails with the carrier rejection reasons when the model declares no reference mode", async () => {
    const db = makeDb();
    db.insert(providerConfigs)
      .values({
        id: "pcf_comfy",
        providerId: "comfyui",
        userId: "usr_1",
        enabled: true,
        inputValues: { baseUrl: "http://comfy.test" },
        enabledModels: [],
      })
      .run();
    const current = "https://assets.test/current.png";
    const structured = {
      visualSpec: {
        version: 1,
        kind: "character",
        canonicalName: "Hero",
        aliases: [],
        sourceRefs: [],
        face: "oval face",
        immutableTraits: ["silver ear cuff"],
      },
    };
    db.insert(assets)
      .values({
        id: "hero",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        prompt: "character turnaround",
        structured,
        generatedImagePath: current,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    addMedia(db, "hero", current);
    const plan = planAssetGeneration({
      asset: { id: "hero", type: "character", structured },
      canonicalImage: { candidateId: null, contentHash: "sha256_hero" },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    // studio 文生图档位只声明 `text`：和真实失败现场（个人连接只声明 text）同一条失败路径。
    await expect(
      runImageGeneration(
        db,
        task("hero", { assetGenerationPlan: plan.value }, "comfyui::comfyui-studio-image-t2i"),
        "asset",
      ),
    ).rejects.toThrow(
      /reference_capacity_insufficient:.*\[referenceRejection=reference_mode_not_declared frameRejection=no_gate_passed_keyframe\]/,
    );
    expect(submitBody()).toBeUndefined();
  });

  it("fails required missing hash before provider submission", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "hero",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        generatedImagePath: "https://assets.test/unhashed.png",
        sheetConfirmedImagePath: "https://assets.test/unhashed.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({ id: "shot_missing", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "join_missing",
        projectId: "prj_1",
        storyboardId: "shot_missing",
        assetId: "hero",
        assetKind: "asset",
        order: 0,
      })
      .run();

    await expect(runImageGeneration(db, task("shot_missing"), "storyboard")).rejects.toThrow(
      "reference_unavailable",
    );
    expect(submitBody()).toBeUndefined();
  });

  it("caps the image references at two when nine assets are attached", async () => {
    const db = makeDb();
    const values = Array.from({ length: 9 }, (_, index) => ({
      id: `prop_${index}`,
      projectId: "prj_1",
      type: "prop",
      name: `Prop ${index}`,
      generatedImagePath: `https://assets.test/prop-${index}.png`,
      createdAt: 1,
      updatedAt: 1,
    }));
    db.insert(assets).values(values).run();
    for (const row of values) addMedia(db, row.id, row.generatedImagePath);
    db.insert(storyboards)
      .values({ id: "shot_capacity", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(storyboardAssets)
      .values(
        values.map((row, order) => ({
          id: `join_${row.id}`,
          projectId: "prj_1",
          storyboardId: "shot_capacity",
          assetId: row.id,
          assetKind: "asset",
          order,
        })),
      )
      .run();

    // 超出容量不再让整镜失败：前 2 位是必需图参考，其余 7 个只作文字提及。
    await runImageGeneration(db, task("shot_capacity"), "storyboard");
    expect(submitBody()?.images).toEqual([
      "https://assets.test/prop-0.png",
      "https://assets.test/prop-1.png",
    ]);
  });
});

// ── 生成后的视觉门选片（T-E05-F03-030） ───────────────────────────────────────

const CHARACTER_VISUAL_SPEC = {
  version: 1,
  kind: "character",
  canonicalName: "Hero",
  aliases: [],
  sourceRefs: [],
  face: "oval face",
  immutableTraits: ["silver ear cuff"],
};

const PREVIOUS_IMAGE = "https://assets.test/previous.png";

function seedGatedStoryboard(db: ReturnType<typeof makeDb>, previousImagePath: string | null) {
  db.insert(assets)
    .values({
      id: "hero",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      generatedImagePath: "https://assets.test/hero.png",
      sheetConfirmedImagePath: "https://assets.test/hero.png",
      structured: { visualSpec: CHARACTER_VISUAL_SPEC },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  addMedia(db, "hero", "https://assets.test/hero.png");
  db.insert(storyboards)
    .values({
      id: "shot_gate",
      projectId: "prj_1",
      order: 0,
      imagePath: previousImagePath,
      visualPrompt: "Hero walks in",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  if (previousImagePath) addMedia(db, "previous", previousImagePath);
  db.insert(storyboardAssets)
    .values({
      id: "join_hero_gate",
      projectId: "prj_1",
      storyboardId: "shot_gate",
      assetId: "hero",
      assetKind: "asset",
      order: 0,
    })
    .run();
}

function previousSelectedCandidate(db: ReturnType<typeof makeDb>) {
  db.insert(mediaCandidates)
    .values({
      id: "mcd_previous",
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "shot_gate",
      mediaKind: "image",
      filePath: PREVIOUS_IMAGE,
      state: "succeeded",
      selected: true,
      selectedAt: 5,
      createdAt: 5,
    })
    .run();
}

function analyzerWith(facet: "match" | "mismatch"): ContinuityVisionAnalyzer {
  return async (frame) =>
    frame.subjects.map(
      (subject): ContinuityFrameObservation => ({
        subjectId: subject.subjectId,
        visible: true,
        facets: { immutableTraits: facet, signatureMarks: facet },
        state: {},
        confidence: "high",
      }),
    );
}

describe("image worker visual gate selection", () => {
  it("keeps a fail-gated generation as an unselected candidate and preserves the previous selection", async () => {
    const db = makeDb();
    seedGatedStoryboard(db, PREVIOUS_IMAGE);
    previousSelectedCandidate(db);

    await runImageGeneration(db, task("shot_gate"), "storyboard", undefined, undefined, {
      analyzeFrame: analyzerWith("mismatch"),
      visionModelId: "continuity-vision-test",
    });

    const board = db.select().from(storyboards).where(eq(storyboards.id, "shot_gate")).get()!;
    expect(board.imagePath).toBe(PREVIOUS_IMAGE);
    const candidates = db.select().from(mediaCandidates).all();
    expect(candidates).toHaveLength(2);
    const generated = candidates.find((row) => row.id !== "mcd_previous")!;
    expect(generated).toMatchObject({ selected: false, generationSnapshotRef: expect.any(String) });
    expect(candidates.find((row) => row.id === "mcd_previous")?.selected).toBe(true);
    const run = db
      .select()
      .from(deliveryGateRuns)
      .where(eq(deliveryGateRuns.candidateId, generated.id))
      .get();
    expect(run).toMatchObject({ status: "fail", candidateKind: "media_candidate" });
  });

  it("replaces the canonical image only after the visual gate passes", async () => {
    const db = makeDb();
    seedGatedStoryboard(db, PREVIOUS_IMAGE);
    previousSelectedCandidate(db);

    await runImageGeneration(db, task("shot_gate"), "storyboard", undefined, undefined, {
      analyzeFrame: analyzerWith("match"),
      visionModelId: "continuity-vision-test",
    });

    const candidates = db.select().from(mediaCandidates).all();
    const generated = candidates.find((row) => row.id !== "mcd_previous")!;
    expect(generated.selected).toBe(true);
    expect(generated.filePath).toBeTruthy();
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "shot_gate")).get()?.imagePath,
    ).toBe(generated.filePath);
    // 被替换的规范行与它的快照都保留。
    expect(candidates.find((row) => row.id === "mcd_previous")).toMatchObject({
      selected: false,
      filePath: PREVIOUS_IMAGE,
    });
    expect(
      db.select().from(deliveryGateRuns).where(eq(deliveryGateRuns.candidateId, generated.id)).get()
        ?.status,
    ).toBe("pass");
  });

  it("leaves a first image unselected when vision is unavailable and let a strict confirmation promote it", async () => {
    const db = makeDb();
    seedGatedStoryboard(db, null);

    await runImageGeneration(db, task("shot_gate"), "storyboard");

    const board = db.select().from(storyboards).where(eq(storyboards.id, "shot_gate")).get()!;
    const generated = db.select().from(mediaCandidates).get()!;
    expect(generated.selected).toBe(false);
    // 首图等待确认期间，对象仍可正常使用。
    expect(board.imagePath).toBe(generated.filePath);
    expect(
      db.select().from(deliveryGateRuns).where(eq(deliveryGateRuns.candidateId, generated.id)).get()
        ?.status,
    ).toBe("unchecked");

    const refused = selectMediaCandidate(db, { projectId: "prj_1", candidateId: generated.id });
    expect(refused).toMatchObject({ error: "visual_gate_confirmation_required" });
    const confirmed = selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: generated.id,
      confirmation: { confirmed: true, actor: "usr_1", reason: "vision model unavailable" },
    });
    if ("error" in confirmed) throw new Error(confirmed.error);
    expect(confirmed.gate.status).toBe("unavailable");
    expect(
      db.select().from(mediaCandidates).where(eq(mediaCandidates.id, generated.id)).get()?.selected,
    ).toBe(true);
  });
});

/** 原始重复受理失败见 docs/fixlog/2026-10-16-漫剧全流程故障修复.md。 */
describe("regression: 图片已受理后不能整任务重提（2026-10-16）", () => {
  function seedSimpleShot(db: ReturnType<typeof makeDb>) {
    db.insert(storyboards)
      .values({
        id: "recover_shot",
        projectId: "prj_1",
        order: 0,
        visualPrompt: "a simple landscape",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  it("regression: 下载失败通过真实任务中心一次失败，不重复提交，人工重试同任务也被拦住（2026-10-16）", async () => {
    const db = makeDb();
    seedSimpleShot(db);
    fakeProvider.failDownload = true;
    const center = new TaskCenter(db, { pollMs: 10 });
    center.registerWorker("storyboard_image_generation", (row, signal) =>
      runImageGeneration(db, row, "storyboard", signal),
    );
    const row = center.create({
      projectId: "prj_1",
      type: "storyboard_image_generation",
      model: encodeModelRef("generic-image", "default"),
      relatedObject: { kind: "storyboard", id: "recover_shot" },
    });
    center.start();
    try {
      await vi.waitFor(() => expect(center.get(row.id)?.state).toBe("failed"), { timeout: 20000 });
      expect(center.get(row.id)?.retryCount).toBe(0);
      expect(center.get(row.id)?.failureReason).toContain("image_result_pending");
      expect(fakeProvider.requests.filter((r) => r.method === "POST")).toHaveLength(1);
      center.retry(row.id);
      await vi.waitFor(() => expect(center.get(row.id)?.state).toBe("failed"), { timeout: 20000 });
      expect(fakeProvider.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    } finally {
      center.stop();
      db.$client.close();
    }
  });
  it("regression: 已保存候选后的质检异常不重提，成功媒体候选保留（2026-10-16）", async () => {
    const db = makeDb();
    seedGatedStoryboard(db, PREVIOUS_IMAGE);
    previousSelectedCandidate(db);
    const row = task("shot_gate");
    const wiring = {
      analyzeFrame: async () => {
        throw new Error("qa_unavailable");
      },
      visionModelId: "fixture-vision",
    };
    // 视觉服务异常在现有质量 owner 内可降级；只有向外抛出的后处理错误才需要阻止重提。
    await runImageGeneration(db, row, "storyboard", undefined, undefined, wiring);
    expect(fakeProvider.requests.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(
      db
        .select()
        .from(mediaCandidates)
        .all()
        .some((candidate) => candidate.state === "succeeded"),
    ).toBe(true);
    db.$client.close();
  });
});

/** 图片候选存储不可用时，任务诊断仍必须挡住重复收费提交。 */
it.each(["media_candidates", "usage_records"])(
  "regression: %s 后处理写入失败仍保留受理事实且同任务只提交一次（2026-10-16）",
  async (table) => {
    const db = makeDb();
    db.insert(storyboards)
      .values({
        id: "persist_failure",
        projectId: "prj_1",
        order: 0,
        visualPrompt: "a landscape",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.$client.exec(
      `CREATE TEMP TRIGGER reject_output BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'output_store_unavailable'); END`,
    );
    const center = new TaskCenter(db, { pollMs: 10 });
    center.registerWorker("storyboard_image_generation", (row, signal) =>
      runImageGeneration(db, row, "storyboard", signal),
    );
    const row = center.create({
      projectId: "prj_1",
      type: "storyboard_image_generation",
      model: encodeModelRef("generic-image", "default"),
      relatedObject: { kind: "storyboard", id: "persist_failure" },
    });
    center.start();
    try {
      await vi.waitFor(() => expect(center.get(row.id)?.state).toBe("failed"), { timeout: 20000 });
      expect(center.get(row.id)?.retryCount).toBe(0);
      expect(center.get(row.id)?.failureReason).toContain("image_result_pending");
      const diagnostics = center.get(row.id)?.payload.outputDiagnostics as {
        imageDispatch?: { phase: string };
      };
      expect(diagnostics.imageDispatch?.phase).toBe("produced");
      center.retry(row.id);
      await vi.waitFor(() => expect(center.get(row.id)?.state).toBe("failed"), { timeout: 20000 });
      expect(fakeProvider.requests.filter((r) => r.method === "POST")).toHaveLength(1);
      if (table === "usage_records")
        expect(
          db
            .select()
            .from(mediaCandidates)
            .all()
            .some((r) => r.state === "succeeded"),
        ).toBe(true);
    } finally {
      center.stop();
      db.$client.close();
    }
  },
);
