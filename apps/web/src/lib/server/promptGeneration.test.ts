/**
 * `promptGeneration` 的主用例：单对象提示词的授权、依赖闭包、引用格式与生产编译分支。
 *
 * 夹具边界：`./llm` 被整体替掉——`buildRecordingLlmClient` 只返回记录调用的桩，需要模型输出时
 * 按用例 `llmCall.mockResolvedValue(...)`；SQLite、迁移、任务中心与技能库都走真实实现。断言里的
 * 提示词正文来自桩返回的文本，不依赖真实模型。
 * 回归分组来源：单对象入口与依赖闭包见 `docs/fixlog/20260622-单对象提示词入口与依赖闭包统一.md`，
 * 旧画幅拒写见 `docs/fixlog/20260623-资产图片比例统一16-9.md`，引用格式归口见
 * `docs/fixlog/20260623-分镜提示词引用格式归口.md`，单发违约硬失败见
 * `docs/fixlog/20260701-技能注入与单发提示词稳定性.md`，入队预检见
 * `docs/fixlog/20260702-视频轨道提示词入队预检缺失.md`，原子化 `authorObjectPrompt` 见
 * `docs/designs/2026-09-05-提示词生成与媒体生成原子化.md`。
 */

import { join } from "node:path";
import {
  type MuvkaDb,
  assets,
  characterBios,
  createDb,
  derivedAssets,
  episodeProductionWorkspaces,
  mediaAssetVersions,
  modelBindings,
  projects,
  providerConfigs,
  referenceBreakdownShots,
  referenceBreakdowns,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  storyboardAssets,
  storyboardReferenceSuggestions,
  storyboards,
  users,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import { COMFYUI_LOCAL_WORKFLOW_IDS } from "@muvka/providers";
import {
  type CapabilityProfile,
  type LightingSpec,
  type MaterialManifest,
  type PlanSlice,
  canonicalJsonStringify,
  computeSnapshotCanonicalHash,
} from "@muvka/shared";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const llmCall = vi.fn();
vi.mock("./llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./llm")>();
  return {
    ...actual,
    buildRecordingLlmClient: () => ({ call: llmCall }),
  };
});

import {
  DERIVED_TEMPLATE_DEFAULTS,
  PromptGenerationError,
  authorObjectPrompt,
  buildGamePromoPromptAssembly,
  buildGamePromoPromptAssemblyResult,
  buildPromoAspectReframeInstruction,
  compileProductionPrompt,
  composeRefinePrompt,
  enqueueObjectPromptGeneration,
  prepareAndCompileProductionPrompt,
  previewObjectPromptBasis,
  promptFingerprint,
  resolveObjectPrompt,
  resolveVideoTrackReferenceClosure,
  runObjectPromptGeneration,
} from "./promptGeneration";
import {
  projectLightingToPromptText,
  projectViewAngleToPromptText,
} from "./promptVisualDirectionProjection";

function makeDb(): MuvkaDb {
  const db = createDb(":memory:");
  runMigrations(db, join(process.cwd(), "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Prompt fixture",
      artStyle: "2d_flat_design",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(providerConfigs)
    .values([
      {
        id: "pc_text",
        providerId: "openai-compatible",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:1", apiKey: "test" },
        enabledModels: ["custom"],
      },
      {
        id: "pc_image",
        providerId: "generic-image",
        enabled: true,
        inputValues: {},
        enabledModels: ["default"],
      },
      {
        id: "pc_video",
        providerId: "generic-video",
        enabled: true,
        inputValues: {},
        enabledModels: ["first-frame-default"],
      },
    ])
    .run();
  return db;
}

function insertEpisode(db: MuvkaDb) {
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "第一集",
      content: "主角进入车站并发现目标。",
      structured: { plot: "station encounter" },
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("regression: 单对象提示词统一入口与依赖闭包（2026-06-22）", () => {
  beforeEach(() => {
    llmCall.mockReset();
  });

  it("基础资产闭包只包含对象、风格和模型，不注入剧集或衍生资产", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "二十六岁调查员，短发，深色风衣",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "outfit",
        name: "雨衣状态",
        usageScenario: "第二集暴雨",
        createdAt: 1,
      })
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_1" });
    const ids = resolved.manifest.nodes.map((node) => node.id);

    expect(resolved.manifest.closed).toBe(true);
    expect(ids).toContain("target");
    expect(ids).toContain("style_section");
    expect(ids).toContain("target_profile");
    expect(ids).not.toContain("base_asset");
    expect(resolved.source).toContain("图片画布必须是 16:9");
    expect(resolved.source).not.toContain("第二集暴雨");
  });

  it("regression: Studio 文生图工作流导致资产提示词立即报模型缺失（2026-11-28）", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "prop",
        projectId: "prj_1",
        type: "prop",
        name: "断刀",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(providerConfigs)
      .values({
        id: "pc_comfy",
        providerId: "comfyui",
        enabled: true,
        inputValues: {},
        enabledModels: [],
      })
      .run();
    db.insert(modelBindings)
      .values({
        id: "binding",
        kind: "image",
        slot: "default",
        providerId: "comfyui",
        modelName: `comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`,
      })
      .run();
    const preview = () => previewObjectPromptBasis(db, "prj_1", { kind: "asset", id: "prop" });
    const profile = preview().manifest.nodes.find((node) => node.id === "target_profile");
    expect(JSON.parse(profile?.summary ?? "null")).toMatchObject({
      providerId: "comfyui",
      modelName: "comfyui-studio-image-t2i",
      modes: ["text"],
    });

    db.update(providerConfigs)
      .set({ enabled: false })
      .where(eq(providerConfigs.id, "pc_comfy"))
      .run();
    expect(preview).toThrowError(
      expect.objectContaining({ code: "prompt_target_profile_missing" }),
    );
    db.update(providerConfigs)
      .set({ enabled: true })
      .where(eq(providerConfigs.id, "pc_comfy"))
      .run();
    for (const modelName of ["comfyui-unknown:cwf_test", "comfyui-video:cwf_test"]) {
      db.update(modelBindings).set({ modelName }).where(eq(modelBindings.id, "binding")).run();
      expect(preview).toThrowError(
        expect.objectContaining({ code: "prompt_target_profile_missing" }),
      );
    }
  });

  it("衍生资产把基础身份与变化量同时纳入闭包，基础资产缺失时拒绝执行", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "短发，深色风衣",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "injured",
        name: "受伤状态",
        usageScenario: "左臂包扎",
        createdAt: 1,
      })
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", {
      kind: "derived_asset",
      id: "drv_1",
    });
    expect(resolved.manifest.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining(["target", "base_asset", "style_section"]),
    );
    expect(resolved.source).toContain("短发，深色风衣");
    expect(resolved.source).toContain("左臂包扎");
    expect(resolved.source).toContain("图片画布必须是 16:9");

    db.insert(assets)
      .values({
        id: "ast_other",
        projectId: "prj_other",
        type: "character",
        name: "其他项目角色",
        description: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.update(derivedAssets).set({ baseAssetId: "ast_other" }).run();
    expect(() =>
      resolveObjectPrompt(db, "prj_1", { kind: "derived_asset", id: "drv_1" }),
    ).toThrowError(PromptGenerationError);
  });

  it("regression: 资产和衍生资产提示词剥离旧画幅指令，剥离后无内容才拒绝（2026-06-23）", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "短发，深色风衣",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "outfit",
        name: "雨衣状态",
        usageScenario: "黄色雨衣",
        createdAt: 1,
      })
      .run();
    const center = new TaskCenter(db);

    const assetTask = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "asset", id: "ast_1" },
      mode: "generate",
    });
    // 旧画幅片段会被剥离，其余内容保留（不再整条拒绝）。
    llmCall.mockResolvedValue({
      text: "character design sheet, aspect ratio 4:1, front side back views, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await runObjectPromptGeneration(db, assetTask.task, async () => undefined);
    const savedAssetPrompt = db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.prompt;
    expect(savedAssetPrompt).toContain("front side back views");
    expect(savedAssetPrompt).not.toMatch(/(?<![\d.])4:1/);
    expect(llmCall).toHaveBeenCalledTimes(1);
    // 全是画幅指令、剥离后没有任何有效内容时仍拒绝（两次都违约才允许整任务失败）。
    db.update(assets).set({ prompt: "" }).where(eq(assets.id, "ast_1")).run();
    llmCall.mockResolvedValue({
      text: "aspect ratio 4:1",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    const rejectedTask = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "asset", id: "ast_1" },
      mode: "generate",
    });
    await expect(
      runObjectPromptGeneration(db, rejectedTask.task, async () => undefined),
    ).rejects.toMatchObject({ code: "prompt_invalid_asset_aspect" });
    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.prompt).toBe("");

    const derivedTask = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "derived_asset", id: "drv_1" },
      mode: "generate",
    });
    llmCall.mockResolvedValue({
      text: "character design sheet, 画面比例 1:1, yellow rain coat, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await runObjectPromptGeneration(db, derivedTask.task, async () => undefined);
    const savedDerivedPrompt = db
      .select()
      .from(derivedAssets)
      .where(eq(derivedAssets.id, "drv_1"))
      .get()?.prompt;
    expect(savedDerivedPrompt).toContain("yellow rain coat");
    expect(savedDerivedPrompt).not.toContain("1:1");
  });

  it("分镜闭包吸收当前剧情事实、父剧本、同场连续性、工作区、风格和全部有序引用", () => {
    const db = makeDb();
    insertEpisode(db);
    db.insert(assets)
      .values([
        {
          id: "ast_role",
          projectId: "prj_1",
          type: "character",
          name: "林岚",
          description: "短发调查员",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_scene",
          projectId: "prj_1",
          type: "scene",
          name: "旧车站",
          description: "拱顶候车厅",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(storyboards)
      .values([
        {
          id: "sb_0",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 2,
          order: 0,
          videoDesc: { visual: "林岚站在入口左侧", characterAction: "观察大厅" },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "sb_1",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 2,
          order: 1,
          subtitle: "目标出现了",
          videoDesc: {
            visual: "林岚从入口左侧看向大厅中央的旧车站时钟",
            scene: "旧车站候车厅",
            shotSize: "wide",
            cameraMovement: "push_in",
            characterAction: "抬头观察时钟",
            emotion: "警觉",
          },
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(storyboardAssets)
      .values([
        {
          id: "sba_1",
          projectId: "prj_1",
          storyboardId: "sb_1",
          assetId: "ast_role",
          assetKind: "asset",
          order: 0,
        },
        {
          id: "sba_2",
          projectId: "prj_1",
          storyboardId: "sb_1",
          assetId: "ast_scene",
          assetKind: "asset",
          order: 1,
        },
      ])
      .run();
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "保持入口到大厅中央的视轴",
        structured: {},
        updatedAt: 1,
      })
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", {
      kind: "storyboard",
      id: "sb_1",
    });
    const ids = resolved.manifest.nodes.map((node) => node.id);

    expect(ids).toEqual(
      expect.arrayContaining([
        "target",
        "script_episode",
        "same_scene_siblings",
        "production_workspaces",
        "general_skill",
        "style_section",
        "reference:1",
        "reference:2",
      ]),
    );
    expect(resolved.referenceMap.map((ref) => ref.token)).toEqual(["@图1", "@图2"]);
    expect(resolved.source).toContain("抬头观察时钟");
    expect(resolved.source).toContain("入口左侧");
    expect(resolved.source).toContain("主角进入车站");
    expect(
      resolved.manifest.nodes.every((node) =>
        resolved.manifest.receipts.some((receipt) => receipt.nodeId === node.id),
      ),
    ).toBe(true);
  });

  it("待处理的参考建议不进入分镜提示词素材：有无建议两次解析的素材与来源逐字相同", () => {
    const db = makeDb();
    insertEpisode(db);
    db.insert(storyboards)
      .values({
        id: "sb_ref",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        episode: 1,
        sceneNo: 1,
        order: 0,
        durationSec: 3,
        videoDesc: { visual: "林岚走进候车厅", shotSize: "wide", cameraMovement: "static" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const before = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_ref" });

    db.insert(mediaAssetVersions)
      .values({
        id: "ver_ref",
        ownerUserId: "usr_1",
        dataRef: "storage/videos/ver_ref.mp4",
        sha256: "ref",
        byteLength: 1,
        mediaKind: "video",
        mediaType: "video/mp4",
        createdAt: 1,
      })
      .run();
    db.insert(referenceBreakdowns)
      .values({
        id: "rbd_1",
        projectId: "prj_1",
        sourceMediaVersionId: "ver_ref",
        params: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(referenceBreakdownShots)
      .values({
        id: "rbs_1",
        breakdownId: "rbd_1",
        projectId: "prj_1",
        ord: 0,
        startMs: 0,
        endMs: 7_700,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardReferenceSuggestions)
      .values({
        id: "rsg_1",
        projectId: "prj_1",
        storyboardId: "sb_ref",
        breakdownId: "rbd_1",
        shotId: "rbs_1",
        suggested: { shotSize: "extreme_close_up", cameraMovement: "whip_pan", durationSec: 7.7 },
        baseline: { shotSize: "wide", cameraMovement: "static", durationSec: 3 },
        fieldStates: { shotSize: "pending", cameraMovement: "pending", durationSec: "pending" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(db.select().from(storyboardReferenceSuggestions).all()).toHaveLength(1);

    const after = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_ref" });
    expect(after.source).toBe(before.source);
    expect(after.manifest).toEqual(before.manifest);
    expect(after.source).not.toContain("extreme_close_up");
    expect(after.source).not.toContain("whip_pan");
    expect(after.source).not.toContain("7.7");
  });

  it("任务执行前后都校验提示词和依赖指纹，成功后只写目标对象", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "prop",
        name: "怀表",
        description: "黄铜外壳，表盖有裂痕",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "asset", id: "ast_1" },
      mode: "generate",
    });
    llmCall.mockResolvedValue({
      text: "prop design sheet, isolated brass pocket watch, cracked lid, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await runObjectPromptGeneration(db, result.task, async () => undefined);
    expect(db.select().from(assets).get()?.prompt).toContain("cracked lid");

    const stale = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "asset", id: "ast_1" },
      mode: "regenerate",
    });
    db.update(assets).set({ prompt: "用户手工修改" }).run();
    await expect(
      runObjectPromptGeneration(db, stale.task, async () => undefined),
    ).rejects.toMatchObject({
      code: "prompt_changed",
    });
    expect(db.select().from(assets).get()?.prompt).toBe("用户手工修改");
  });

  it("regression: 入队后依赖发生漂移仍按当前依赖重新生成，不再因依赖指纹不一致而整批失败（2026-06-22）", async () => {
    // 批量分镜创作会改掉每行的依赖清单（同场新增的兄弟行会改掉彼此的指纹）。worker 按
    // 「当前」依赖生成，所以入队时刻的依赖漂移不得中止任务：旧实现抛
    // prompt_dependency_changed 且 maxRetries:0，会整批静默丢失
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_drift",
        projectId: "prj_1",
        type: "prop",
        name: "油灯",
        description: "锈迹斑斑的铜油灯",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "asset", id: "ast_drift" },
      mode: "generate",
    });
    // 入队之后才改掉依赖（资产自身的来源描述）：依赖清单指纹与入队快照已经对不上
    db.update(assets).set({ description: "崭新的黄铜油灯，灯芯雪白" }).run();
    llmCall.mockResolvedValue({
      text: "prop design sheet, polished brass oil lamp, white wick, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await runObjectPromptGeneration(db, result.task, async () => undefined);
    // 按当前依赖重新生成，而不是失败
    expect(db.select().from(assets).get()?.prompt).toContain("white wick");
  });

  it("分镜输出出现未关联引用时拒绝保存并保留原提示词", async () => {
    const db = makeDb();
    insertEpisode(db);
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "短发调查员",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        sceneNo: 1,
        order: 0,
        visualPrompt: "原提示词",
        videoDesc: { visual: "林岚走入大厅", characterAction: "向前走" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_1",
        projectId: "prj_1",
        storyboardId: "sb_1",
        assetId: "ast_1",
        assetKind: "asset",
        order: 0,
      })
      .run();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "regenerate",
    });
    llmCall.mockResolvedValue({
      text: "wide shot, @图2 walks into the hall",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await expect(
      runObjectPromptGeneration(db, result.task, async () => undefined),
    ).rejects.toMatchObject({ code: "prompt_reference_unknown" });
    expect(db.select().from(storyboards).get()?.visualPrompt).toBe("原提示词");

    llmCall.mockResolvedValue({
      text: "wide shot, @图1 walks into the hall",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await runObjectPromptGeneration(db, result.task, async () => undefined);
    const saved = db.select().from(storyboards).get()?.visualPrompt ?? "";
    expect(saved).toContain("画面事实：");
    // Stored in the canonical @[asset:ID] owner, NOT the delivery-only @图N token.
    expect(saved).toContain("@[asset:ast_1]走入大厅");
    expect(saved).not.toMatch(/@图\d/);
    expect(saved.split("@[asset:ast_1]").length - 1).toBeGreaterThanOrEqual(2);
    expect(saved).not.toContain("林岚");
  });

  it("regression: 关联衍生角色时按基础身份名绑定引用，正文不泄漏角色名、不残留@图N（20260623-分镜提示词引用格式归口）", async () => {
    // 真实数据形状：这一行关联的是衍生角色「背包版」（基础角色「王大锤」），事实里却用基础名
    //「王大锤」。落库的提示词必须把这个名字绑成规范的 `@[asset:ID]`，不得泄漏裸名字，也不得
    // 再存只用于交付展示的 `@图N` 记号或错拼的「@图1 为@图1角色」标签
    const db = makeDb();
    insertEpisode(db);
    db.insert(assets)
      .values({
        id: "ast_wang",
        projectId: "prj_1",
        type: "character",
        name: "王大锤",
        description: "落魄推官",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "dst_bag",
        projectId: "prj_1",
        baseAssetId: "ast_wang",
        kind: "variant",
        name: "背包版",
        usageScenario: "背包出行",
        createdAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        sceneNo: 1,
        order: 0,
        visualPrompt: "原提示词",
        videoDesc: { visual: "王大锤从俯卧状态猛然坐起", characterAction: "撑地坐起" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_1",
        projectId: "prj_1",
        storyboardId: "sb_1",
        assetId: "dst_bag",
        assetKind: "derived_asset",
        order: 0,
      })
      .run();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "regenerate",
    });
    // 模型用基础名引用角色——正是旧的 `@图N` 加名字字符串方案绑不住的那种泄漏
    llmCall.mockResolvedValue({
      text: "medium close, 王大锤 从俯卧状态猛然坐起",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await runObjectPromptGeneration(db, result.task, async () => undefined);
    const saved = db.select().from(storyboards).get()?.visualPrompt ?? "";
    expect(saved).toContain("@[asset:dst_bag]");
    expect(saved).not.toContain("王大锤");
    expect(saved).not.toMatch(/@图\d/);
    expect(saved).not.toContain("为@[asset");
  });

  it("视频轨道闭包使用有序成员关系和目标模型格式，执行仍复用确定性 formatter", async () => {
    const db = makeDb();
    insertEpisode(db);
    db.insert(storyboards)
      .values([
        {
          id: "sb_1",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          sceneNo: 1,
          order: 0,
          videoDesc: { visual: "入口", characterAction: "进入" },
          // first_frame 模型的关键帧闭包预检要求首个成员已有分镜图片
          //（20260702-视频轨道提示词入队预检）
          imagePath: "objects/sb_1.png",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "sb_2",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          sceneNo: 1,
          order: 1,
          videoDesc: { visual: "大厅", characterAction: "停下" },
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        order: 0,
        model: "generic-video::first-frame-default",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values([
        {
          id: "vts_1",
          projectId: "prj_1",
          videoTrackId: "trk_1",
          storyboardId: "sb_1",
          order: 0,
        },
        {
          id: "vts_2",
          projectId: "prj_1",
          videoTrackId: "trk_1",
          storyboardId: "sb_2",
          order: 1,
        },
      ])
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", {
      kind: "video_track",
      id: "trk_1",
    });
    expect(resolved.manifest.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining([
        "target",
        "ordered_storyboards",
        "target_profile",
        "video_style_tags",
      ]),
    );
    expect(resolved.manifest.nodes.find((node) => node.id === "ordered_storyboards")?.source).toBe(
      "video_track_storyboards",
    );

    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_1" },
      mode: "generate",
    });
    await runObjectPromptGeneration(db, result.task, async () => {
      db.update(videoTracks).set({ prompt: "deterministic formatted video prompt" }).run();
      return undefined;
    });
    expect(db.select().from(videoTracks).get()?.prompt).toBe(
      "deterministic formatted video prompt",
    );
  });
});

describe("regression: 提示词生成与媒体生成原子化 authorObjectPrompt（2026-09-05）", () => {
  beforeEach(() => {
    llmCall.mockReset();
  });

  it("成功时写回 prompt 与 promptStatus=authored，并返回校验通过的文本", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "墨镜男",
        description: "戴墨镜的男性角色，黑色皮夹克",
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    llmCall.mockResolvedValue({
      text: "character design sheet, front view, side view, back view, 16:9 canvas, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    const output = await authorObjectPrompt(
      db,
      "prj_1",
      { kind: "asset", id: "ast_1" },
      {
        traceOperationId: "op_1",
      },
    );

    expect(output).toContain("front view");
    const row = db.select().from(assets).where(eq(assets.id, "ast_1")).get();
    expect(row?.prompt).toBe(output);
    expect(row?.promptStatus).toBe("authored");
  });

  it("持续违约时抛出且不覆盖既有 prompt/promptStatus（fail closed）", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "墨镜男",
        description: "戴墨镜的男性角色，黑色皮夹克",
        prompt: "旧的合法提示词",
        promptStatus: "authored",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    // 两次调用都只返回画幅指令（剥离后无有效内容），触发一次修复轮后仍失败。
    llmCall.mockResolvedValue({
      text: "aspect ratio 4:1",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await expect(
      authorObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_1" }, { traceOperationId: "op_1" }),
    ).rejects.toMatchObject({ code: "prompt_invalid_asset_aspect" });

    const row = db.select().from(assets).where(eq(assets.id, "ast_1")).get();
    expect(row?.prompt).toBe("旧的合法提示词");
    expect(row?.promptStatus).toBe("authored");
  });
});

describe("regression: 批量生成撰写调用回落到第一个启用 provider 的占位模型（2026-10-09）", () => {
  // fixlog：docs/fixlog/2026-10-09-批量生成提示词模型回落与工作流选档.md
  beforeEach(() => {
    llmCall.mockReset();
  });

  function insertCharacter(db: MuvkaDb) {
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "墨镜男",
        description: "戴墨镜的男性角色，黑色皮夹克",
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  it("authorObjectPrompt 不带 authoringModel 时，llm.call 用项目默认文本模型而不是空 ref", async () => {
    const db = makeDb();
    insertCharacter(db);
    llmCall.mockResolvedValue({
      text: "character design sheet, front view, side view, back view, 16:9 canvas, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await authorObjectPrompt(
      db,
      "prj_1",
      { kind: "asset", id: "ast_1" },
      { traceOperationId: "op_1" },
    );

    expect(llmCall).toHaveBeenCalled();
    // 夹具里唯一启用的文本 provider 是 openai-compatible（模型 custom）；
    // 空 ref 交给 llm.call 会回落「第一个启用 provider」，与 resolveObjectPrompt 的项目默认口径分叉。
    const models = llmCall.mock.calls.map(
      (call) => (call[0] as { model?: string } | undefined)?.model,
    );
    expect(models).toEqual(["openai-compatible::custom"]);
  });

  it("显式传 authoringModel 时 llm.call 原样使用它，不被默认链改写", async () => {
    const db = makeDb();
    insertCharacter(db);
    llmCall.mockResolvedValue({
      text: "character design sheet, front view, side view, back view, 16:9 canvas, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await authorObjectPrompt(
      db,
      "prj_1",
      { kind: "asset", id: "ast_1" },
      // 裸模型名（不带 provider 前缀）可解析到夹具里启用的连接，且与默认 ref 字面不同，
      // 能证明透传没有被默认链改写。
      { authoringModel: "custom", traceOperationId: "op_1" },
    );

    const models = llmCall.mock.calls.map(
      (call) => (call[0] as { model?: string } | undefined)?.model,
    );
    expect(models).toEqual(["custom"]);
  });
});

describe("game_promo 双画幅提示词重新构图（D-054）", () => {
  it("同一分镜的横竖画幅提示词约束不同，且既有场景不注入新约束", () => {
    const wide = buildPromoAspectReframeInstruction("game_promo", "16:9", {
      "16:9": "主体与玩法信息横向展开",
      "9:16": "主体放大并在上下保留呼吸空间",
    });
    const vertical = buildPromoAspectReframeInstruction("game_promo", "9:16", {
      "16:9": "主体与玩法信息横向展开",
      "9:16": "主体放大并在上下保留呼吸空间",
    });

    expect(wide).not.toBe(vertical);
    expect(wide).toContain("16:9");
    expect(wide).toContain("横向展开");
    expect(vertical).toContain("9:16");
    expect(vertical).toContain("主体放大");
    expect(vertical).toContain("上下安全区");
    expect(vertical).toContain("关键信息不贴边");
    expect(vertical).toContain("钩子主体居中偏上");
    expect(
      buildPromoAspectReframeInstruction("comic_drama", "9:16", {
        "16:9": "旧项目横屏约束",
        "9:16": "旧项目竖屏约束",
      }),
    ).toBe("");
  });
});

describe("game_promo 特征卡提示词组装与一致性锁（D-124/D-125）", () => {
  const leadCard = {
    subjectType: "character",
    silhouette: "tall scout",
    palette: ["indigo", "silver"],
    costumeDetails: ["layered cloak"],
    props: ["silver compass"],
    signatureMarks: ["scar over left eyebrow"],
    negativeTraits: ["no extra limbs"],
    recommendedShotSizes: ["medium_close"],
    lightingNotes: "cool rim light",
    source: "vision" as const,
    confidence: "high" as const,
    modelId: "vision-a",
    imageSha256: "a".repeat(64),
    promptVersion: "feature-card-v1",
  };

  it("按固定公式拼装，主角优先，缺卡保留低置信标记", () => {
    const prompt = buildGamePromoPromptAssembly({
      worldVisualAnchors: ["glass sky", "violet gate"],
      narrativeStylePack: "promo-narrative-character-spotlight: identity cue → action-led payoff",
      leadCharacters: [
        {
          assetId: "hero",
          assetName: "Hero",
          assetDescription: "portal-bound scout",
          card: leadCard,
        },
      ],
      supportingCharacters: [
        {
          assetId: "rival",
          assetName: "Rival",
          assetDescription: "masked rival",
          card: null,
        },
      ],
      sceneFeatureCards: [
        {
          assetId: "scene",
          assetName: "Gate Hall",
          assetDescription: "a hall beneath the glass sky",
          card: leadCard,
        },
      ],
      aspect: "9:16",
      engineDialect: "first_frame",
    });

    expect(prompt).toContain("世界观视觉锚点：glass sky；violet gate");
    expect(prompt).toContain("叙事风格包：promo-narrative-character-spotlight");
    expect(prompt).toContain("主角优先角色特征卡");
    expect(prompt).toContain("角色身份描述锁");
    expect(prompt).toContain("定妆位锁");
    expect(prompt).toContain("场景特征卡");
    expect(prompt).toContain("画幅约束：9:16");
    expect(prompt).toContain("引擎方言：first_frame");
    expect(prompt).toContain('source:"text_fallback" confidence:"low"');
    expect(prompt.indexOf("主角优先角色特征卡")).toBeLessThan(prompt.indexOf("场景特征卡"));
  });

  it("相同特征卡生成逐字节相同的身份描述与定妆位", () => {
    const input = {
      worldVisualAnchors: ["glass sky"],
      narrativeStylePack: "promo-narrative-character-spotlight",
      leadCharacters: [
        { assetId: "hero", assetName: "Hero", assetDescription: "scout", card: leadCard },
      ],
      supportingCharacters: [],
      sceneFeatureCards: [],
      aspect: "16:9",
      engineDialect: "first_frame",
    } as const;
    const first = buildGamePromoPromptAssembly(input);
    const second = buildGamePromoPromptAssembly({
      ...input,
      worldVisualAnchors: ["different sky"],
    });
    const extractLock = (value: string, label: string) =>
      value.match(new RegExp(`${label}：([^\\n]+)`))?.[1];

    expect(extractLock(first, "角色身份描述锁")).toBe(extractLock(second, "角色身份描述锁"));
    expect(extractLock(first, "定妆位锁")).toBe(extractLock(second, "定妆位锁"));
  });

  it("真实 text_fallback 卡进入降级数组，但不会被误写成缺卡", () => {
    const fallbackCard = {
      ...leadCard,
      source: "text_fallback" as const,
      confidence: "low" as const,
      modelId: "feature-card-fallback",
    };
    const result = buildGamePromoPromptAssemblyResult({
      worldVisualAnchors: ["glass sky"],
      narrativeStylePack: "character spotlight",
      leadCharacters: [{ assetId: "hero-fallback", assetName: "Hero", card: fallbackCard }],
      supportingCharacters: [],
      sceneFeatureCards: [{ assetId: "scene-high", assetName: "Gate Hall", card: leadCard }],
      aspect: "16:9",
      engineDialect: "ltx_paragraph",
    });

    expect(result.degradedCards).toEqual(["hero-fallback"]);
    expect(result.text).toContain(
      'assetId=hero-fallback assetName=Hero 降级标记 source:"text_fallback" confidence:"low"',
    );
    expect(result.text).not.toContain(
      'assetId=hero-fallback assetName=Hero 降级标记 source:"text_fallback" confidence:"low" card_missing:true',
    );
  });

  it("缺失卡进入降级数组并携带 card_missing 标记", () => {
    const result = buildGamePromoPromptAssemblyResult({
      worldVisualAnchors: ["glass sky"],
      narrativeStylePack: "character spotlight",
      leadCharacters: [
        {
          assetId: "hero-missing",
          assetName: "Missing Hero",
          assetDescription: "text-only identity",
          card: null,
        },
      ],
      supportingCharacters: [],
      sceneFeatureCards: [{ assetId: "scene-high", assetName: "Gate Hall", card: leadCard }],
      aspect: "16:9",
      engineDialect: "ltx_paragraph",
    });

    expect(result.degradedCards).toEqual(["hero-missing"]);
    expect(result.text).toContain(
      'assetId=hero-missing assetName=Missing Hero 降级标记 source:"text_fallback" confidence:"low" card_missing:true',
    );
  });

  it("高置信视觉卡保持正常，兼容字符串 API 不改变正文", () => {
    const input = {
      worldVisualAnchors: ["glass sky"],
      narrativeStylePack: "character spotlight",
      leadCharacters: [{ assetId: "hero-high", assetName: "Hero", card: leadCard }],
      supportingCharacters: [],
      sceneFeatureCards: [{ assetId: "scene-high", assetName: "Gate Hall", card: leadCard }],
      aspect: "16:9",
      engineDialect: "ltx_paragraph",
    } as const;

    const result = buildGamePromoPromptAssemblyResult(input);
    expect(result.degradedCards).toEqual([]);
    expect(result.text).not.toContain("降级标记");
    expect(buildGamePromoPromptAssembly(input)).toBe(result.text);
  });

  it("非高置信视觉卡被标记，并保留真实 source/confidence", () => {
    const mediumVisionCard = {
      ...leadCard,
      confidence: "medium" as const,
    };
    const result = buildGamePromoPromptAssemblyResult({
      worldVisualAnchors: ["glass sky"],
      narrativeStylePack: "character spotlight",
      leadCharacters: [{ assetId: "hero-medium", assetName: "Hero", card: mediumVisionCard }],
      supportingCharacters: [],
      sceneFeatureCards: [{ assetId: "scene-high", assetName: "Gate Hall", card: leadCard }],
      aspect: "16:9",
      engineDialect: "ltx_paragraph",
    });

    expect(result.degradedCards).toEqual(["hero-medium"]);
    expect(result.text).toContain(
      'assetId=hero-medium assetName=Hero 降级标记 source:"vision" confidence:"medium"',
    );
  });
});

describe("视频轨道三视图参考闭包（D-015）", () => {
  it("pose 优先、无 pose 回退 sheet，非 three_view 参考逐值不变", () => {
    const db = makeDb();
    db.insert(assets)
      .values([
        {
          id: "ast_three",
          projectId: "prj_1",
          type: "character",
          name: "三视图角色",
          description: "角色身份",
          referenceImagePath: "references/three.png",
          sheetKind: "three_view",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_single",
          projectId: "prj_1",
          type: "character",
          name: "单图角色",
          description: "既有单图角色",
          referenceImagePath: "references/single.png",
          sheetKind: "single",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(derivedAssets)
      .values({
        id: "pose_three",
        projectId: "prj_1",
        baseAssetId: "ast_three",
        kind: "pose",
        name: "正面全身",
        referenceImagePath: "references/pose.png",
        createdAt: 2,
      })
      .run();

    const refs = [
      {
        id: "ref_three",
        projectId: "prj_1",
        videoTrackId: "track_1",
        sourceKind: "asset",
        sourceId: "ast_three",
        role: "reference_image",
        order: 0,
      },
      {
        id: "ref_single",
        projectId: "prj_1",
        videoTrackId: "track_1",
        sourceKind: "asset",
        sourceId: "ast_single",
        role: "reference_image",
        order: 1,
      },
    ];

    const withPose = resolveVideoTrackReferenceClosure(db, "prj_1", refs);
    expect(withPose[0]).toMatchObject({
      sourceKind: "derived_asset",
      sourceId: "pose_three",
    });
    expect(withPose[1]).toEqual(refs[1]);

    db.delete(derivedAssets).run();
    const withoutPose = resolveVideoTrackReferenceClosure(db, "prj_1", refs);
    expect(withoutPose[0]).toMatchObject({
      sourceKind: "asset",
      sourceId: "ast_three",
      referenceWarning: "three_view_fallback",
    });
    expect(withoutPose[1]).toEqual(refs[1]);
  });
});

describe("regression: 单发提示词违约整任务硬失败，无修复轮（20260701-提示词与技能注入稳定性）", () => {
  beforeEach(() => {
    llmCall.mockReset();
  });

  function makeStoryboardFixture() {
    const db = makeDb();
    insertEpisode(db);
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "短发调查员",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        sceneNo: 1,
        order: 0,
        visualPrompt: "原提示词",
        videoDesc: {
          visual: "林岚走入大厅",
          characterAction: "向前走",
          dialogue: [{ speaker: "林岚", line: "你终于来了" }],
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_1",
        projectId: "prj_1",
        storyboardId: "sb_1",
        assetId: "ast_1",
        assetKind: "asset",
        order: 0,
      })
      .run();
    return db;
  }

  it("无引用映射的分镜明确禁止模型输出 @图N", () => {
    const db = makeDb();
    insertEpisode(db);
    db.insert(storyboards)
      .values({
        id: "sb_no_refs",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        sceneNo: 1,
        order: 0,
        visualPrompt: "原提示词",
        videoDesc: { visual: "办公室桌面", characterAction: "镜头推进" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", {
      kind: "storyboard",
      id: "sb_no_refs",
    });

    expect(resolved.source).toContain(
      "当前分镜没有引用映射；禁止输出任何 @图N 标记，也不要虚构或猜测引用对象。",
    );
  });

  it("首次输出泄漏对白正文时，用违规反馈做一次修复轮并保存修复结果", async () => {
    // 原始失败：单发调用 + maxRetries:0，弱模型把对白写进画面提示词即整任务失败
    //（用户可见为"生成提示词失败"，或成批分镜提示词丢弃）。修复后必须把违规
    // 内容反馈给模型重试一次，而不是直接失败。
    const db = makeStoryboardFixture();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "regenerate",
    });
    llmCall
      .mockResolvedValueOnce({
        // 对白正文写进了画面提示词 → prompt_dialogue_leak
        text: "wide shot, @图1 says 你终于来了 in the hall",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
      })
      .mockResolvedValueOnce({
        text: "wide shot, @图1 walks into the hall",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
      });

    await runObjectPromptGeneration(db, result.task, async () => undefined);

    const saved = db.select().from(storyboards).get()?.visualPrompt ?? "";
    expect(saved).toContain("@[asset:ast_1]");
    expect(saved).not.toMatch(/@图\d/);
    expect(llmCall).toHaveBeenCalledTimes(2);
    // 修复轮必须携带：原任务、模型上一次的原始输出、指名违规的反馈。
    const repairInput = llmCall.mock.calls[1]?.[0] as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(repairInput.messages).toHaveLength(3);
    expect(repairInput.messages[1]?.role).toBe("assistant");
    expect(repairInput.messages[1]?.content).toContain("你终于来了");
    expect(repairInput.messages[2]?.content).toContain("违反了输出契约");
    expect(repairInput.messages[2]?.content).toContain("@图1=林岚");
  });

  it("修复轮仍违规时抛出错误且不写库，修复只允许一次（不出现第三次调用）", async () => {
    const db = makeStoryboardFixture();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "regenerate",
    });
    // 两次都泄漏对白：任务必须失败，且严格只调用两次（1 主 + 1 修复）。
    llmCall.mockResolvedValue({
      text: "wide shot, @图1 says 你终于来了 in the hall",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await expect(
      runObjectPromptGeneration(db, result.task, async () => undefined),
    ).rejects.toMatchObject({ code: "prompt_dialogue_leak" });
    expect(db.select().from(storyboards).get()?.visualPrompt).toBe("原提示词");
    expect(llmCall).toHaveBeenCalledTimes(2);
  });

  it("短台词只是画面描述里的子串时不判泄漏（「总经理？」vs「总经理任命书」）", async () => {
    const db = makeStoryboardFixture();
    db.update(storyboards)
      .set({
        videoDesc: {
          visual: "林岚走入大厅",
          characterAction: "向前走",
          dialogue: [{ speaker: "前台", line: "总经理？" }],
        },
      })
      .run();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "regenerate",
    });
    llmCall.mockResolvedValue({
      text: "wide shot, @图1 receives the 总经理任命书 in the hall",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await runObjectPromptGeneration(db, result.task, async () => undefined);

    expect(db.select().from(storyboards).get()?.visualPrompt).toContain("总经理任命书");
    expect(llmCall).toHaveBeenCalledTimes(1);
  });

  it("首次输出合规时不触发修复轮，只调用一次", async () => {
    const db = makeStoryboardFixture();
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "regenerate",
    });
    llmCall.mockResolvedValue({
      text: "wide shot, @图1 walks into the hall",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await runObjectPromptGeneration(db, result.task, async () => undefined);
    expect(llmCall).toHaveBeenCalledTimes(1);
  });
});

describe("regression: 视频轨道提示词入队无关键帧预检，成批死任务（20260702-视频轨道提示词入队预检）", () => {
  /** 一集 + 两个有序分镜 + 一条轨道；关键帧图片与模型可按分支配置。 */
  function makeTrackFixture(opts: {
    model: string;
    firstImagePath?: string | null;
    lastImagePath?: string | null;
    trackStoryboardImagePath?: string | null;
    trackLastFrameImagePath?: string | null;
    projectType?: string;
    aspectRatio?: string | null;
    aspectNotes?: { "16:9": string; "9:16": string };
    episodeContent?: string;
  }) {
    const db = makeDb();
    if (opts.projectType) {
      db.update(projects)
        .set({ projectType: opts.projectType })
        .where(eq(projects.id, "prj_1"))
        .run();
    }
    insertEpisode(db);
    if (opts.aspectNotes) {
      db.update(scriptEpisodes)
        .set({ structured: { aspectNotes: opts.aspectNotes } })
        .where(eq(scriptEpisodes.id, "sep_1"))
        .run();
    }
    if (opts.episodeContent) {
      db.update(scriptEpisodes)
        .set({ content: opts.episodeContent })
        .where(eq(scriptEpisodes.id, "sep_1"))
        .run();
    }
    db.insert(storyboards)
      .values([
        {
          id: "sb_1",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          sceneNo: 1,
          order: 0,
          videoDesc: { visual: "入口", characterAction: "进入" },
          imagePath: opts.firstImagePath ?? null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "sb_2",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          sceneNo: 1,
          order: 1,
          videoDesc: { visual: "大厅", characterAction: "停下" },
          imagePath: opts.lastImagePath ?? null,
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        order: 0,
        model: opts.model,
        aspectRatio: opts.aspectRatio ?? null,
        storyboardImagePath: opts.trackStoryboardImagePath ?? null,
        lastFrameImagePath: opts.trackLastFrameImagePath ?? null,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values([
        { id: "vts_1", projectId: "prj_1", videoTrackId: "trk_1", storyboardId: "sb_1", order: 0 },
        { id: "vts_2", projectId: "prj_1", videoTrackId: "trk_1", storyboardId: "sb_2", order: 1 },
      ])
      .run();
    return db;
  }

  it("game_promo 的同一分镜轨道按画幅消费各自 aspectNotes，缺依赖时不入队", async () => {
    const aspectNotes = {
      "16:9": "主体与玩法信息横向展开",
      "9:16": "主体放大并在上下保留呼吸空间",
    };
    const resolveInstruction = async (aspect: "16:9" | "9:16") => {
      const db = makeTrackFixture({
        model: "generic-video::first-frame-default",
        firstImagePath: "objects/sb_1.png",
        projectType: "game_promo",
        aspectRatio: aspect,
        aspectNotes,
      });
      const center = new TaskCenter(db);
      const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
        target: { kind: "video_track", id: "trk_1" },
        mode: "generate",
      });
      let instruction = "";
      await runObjectPromptGeneration(db, result.task, async (_task, resolved) => {
        instruction = resolved.videoAspectInstruction ?? "";
        db.update(videoTracks).set({ prompt: instruction }).run();
        return undefined;
      });
      return instruction;
    };

    const wide = await resolveInstruction("16:9");
    const vertical = await resolveInstruction("9:16");
    expect(wide).not.toBe(vertical);
    expect(wide).toContain("16:9");
    expect(vertical).toContain("9:16");
    expect(vertical).toContain("主体放大");

    const contentFallback = makeTrackFixture({
      model: "generic-video::first-frame-default",
      firstImagePath: "objects/sb_1.png",
      projectType: "game_promo",
      aspectRatio: "9:16",
      episodeContent: [
        "## 结构化字段",
        "- **aspectNotes**：",
        "  - **16:9（主）**：主体与玩法信息横向展开，左右保留安全区。",
        "  - **9:16（重构图，非裁剪）**：主体放大并在上下保留呼吸空间。",
      ].join("\n"),
    });
    const fallbackCenter = new TaskCenter(contentFallback);
    const fallbackTask = enqueueObjectPromptGeneration(contentFallback, fallbackCenter, "prj_1", {
      target: { kind: "video_track", id: "trk_1" },
      mode: "generate",
    });
    let fallbackInstruction = "";
    await runObjectPromptGeneration(contentFallback, fallbackTask.task, async (_task, resolved) => {
      fallbackInstruction = resolved.videoAspectInstruction ?? "";
      contentFallback.update(videoTracks).set({ prompt: fallbackInstruction }).run();
      return undefined;
    });
    expect(fallbackInstruction).toContain("9:16");
    expect(fallbackInstruction).toContain("主体放大并在上下保留呼吸空间");
    const missing = makeTrackFixture({
      model: "generic-video::first-frame-default",
      firstImagePath: "objects/sb_1.png",
      projectType: "game_promo",
      aspectRatio: "9:16",
    });
    const center = new TaskCenter(missing);
    expect(() =>
      enqueueObjectPromptGeneration(missing, center, "prj_1", {
        target: { kind: "video_track", id: "trk_1" },
        mode: "generate",
      }),
    ).toThrowError(expect.objectContaining({ code: "prompt_aspect_notes_missing" }) as Error);
    expect(center.list("prj_1", ["pending", "running"])).toHaveLength(0);
  });

  it("game_promo 轨道把工作区、片段快照和特征卡纳入固定公式", () => {
    const aspectNotes = {
      "16:9": "主体与玩法信息横向展开",
      "9:16": "主体放大并在上下保留呼吸空间",
    };
    const db = makeTrackFixture({
      model: "generic-video::first-frame-default",
      firstImagePath: "objects/sb_1.png",
      projectType: "game_promo",
      aspectRatio: "9:16",
      aspectNotes,
    });
    const featureCard = {
      subjectType: "character",
      silhouette: "tall scout",
      palette: ["indigo"],
      costumeDetails: ["layered cloak"],
      props: ["silver compass"],
      signatureMarks: ["scar over left eyebrow"],
      negativeTraits: ["no extra limbs"],
      recommendedShotSizes: ["medium_close"],
      lightingNotes: "cool rim light",
      source: "vision" as const,
      confidence: "high" as const,
      modelId: "vision-a",
      imageSha256: "b".repeat(64),
      promptVersion: "feature-card-v1",
    };
    db.insert(scriptWorkspaces)
      .values([
        {
          id: "ws_skeleton",
          projectId: "prj_1",
          kind: "skeleton",
          structured: { worldBible: { visualAnchors: ["glass sky", "violet gate"] } },
          updatedAt: 1,
        },
        {
          id: "ws_strategy",
          projectId: "prj_1",
          kind: "strategy",
          structured: { narrativeStyles: ["promo-narrative-character-spotlight"] },
          updatedAt: 1,
        },
      ])
      .run();
    db.update(scriptEpisodes)
      .set({
        structured: {
          aspectNotes,
          clipBrief: {
            narrativeStyleId: "promo-narrative-character-spotlight",
            sceneStyleId: "scene-gate-hall",
            castAssetIds: ["hero"],
            sceneAssetIds: ["gate"],
          },
        },
      })
      .where(eq(scriptEpisodes.id, "sep_1"))
      .run();
    db.insert(assets)
      .values([
        {
          id: "hero",
          projectId: "prj_1",
          type: "character",
          name: "Hero",
          description: "portal-bound scout",
          structured: { featureCard },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "gate",
          projectId: "prj_1",
          type: "scene",
          name: "Gate Hall",
          description: "a hall beneath the glass sky",
          structured: { featureCard: { ...featureCard, subjectType: "scene" } },
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    db.update(storyboards)
      .set({ videoDesc: { visual: "入口", characterAction: "进入", assetIds: ["hero", "gate"] } })
      .where(eq(storyboards.id, "sb_1"))
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "video_track", id: "trk_1" });
    expect(resolved.videoAspectInstruction).toContain("世界观视觉锚点：glass sky；violet gate");
    expect(resolved.videoAspectInstruction).toContain(
      "叙事风格包：promo-narrative-character-spotlight；scene:scene-gate-hall",
    );
    expect(resolved.videoAspectInstruction).toContain("主角优先角色特征卡");
    expect(resolved.videoAspectInstruction).toContain("画幅约束：9:16");
    expect(resolved.videoAspectInstruction).toContain("引擎方言：first_frame");
    expect(resolved.manifest.nodes.map((node) => node.id)).toEqual(
      expect.arrayContaining([
        "promo_world_visual_anchors",
        "promo_narrative_style_pack",
        "promo_character_feature_cards",
        "promo_scene_feature_cards",
        "promo_aspect",
        "promo_engine_dialect",
        "promo_prompt_assembly",
      ]),
    );
  });

  it("comic_drama 旧轨道解析不注入 game_promo 公式", () => {
    const db = makeTrackFixture({ model: "generic-video::seedance-2-0" });
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "video_track", id: "trk_1" });
    expect(resolved.videoAspectInstruction).toBeNull();
    expect(resolved.manifest.nodes.some((node) => node.id.startsWith("promo_"))).toBe(false);
  });

  it.each([
    ["comfyui::comfyui-video:cwf_72aa70d78cb04e1b8ebc", "comfyui-video", "first_frame"],
    [
      `comfyui::comfyui-minimax-h3-studio-i2v:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoI2v}`,
      "comfyui-minimax-h3-studio-i2v",
      "minimax_h3_basic",
    ],
    [
      `comfyui-minimax-h3-studio-i2v:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoI2v}`,
      "comfyui-minimax-h3-studio-i2v",
      "minimax_h3_basic",
    ],
  ])("动态 ComfyUI 工作流引用 %s 按规范模型能力解析提示词方言", (ref, name, format) => {
    const db = makeTrackFixture({
      model: ref,
      firstImagePath: "objects/sb_1.png",
    });
    db.insert(providerConfigs)
      .values({
        id: "pc_comfyui",
        providerId: "comfyui",
        enabled: true,
        inputValues: { baseUrl: "http://127.0.0.1:8188" },
        enabledModels: [],
      })
      .run();

    const resolved = resolveObjectPrompt(db, "prj_1", {
      kind: "video_track",
      id: "trk_1",
    });
    const profile = resolved.manifest.nodes.find((node) => node.id === "target_profile");
    expect(JSON.parse(profile?.summary ?? "null")).toMatchObject({
      providerId: "comfyui",
      modelName: name,
      promptFormat: format,
    });
  });

  it("first_frame 模型缺首帧图片时入队被拒绝，不创建注定失败的任务", () => {
    const db = makeTrackFixture({ model: "generic-video::first-frame-default" });
    const center = new TaskCenter(db);

    try {
      enqueueObjectPromptGeneration(db, center, "prj_1", {
        target: { kind: "video_track", id: "trk_1" },
        mode: "generate",
      });
      throw new Error("expected video_track_first_frame_missing");
    } catch (error) {
      expect(error).toBeInstanceOf(PromptGenerationError);
      expect(error).toMatchObject({ code: "video_track_first_frame_missing" });
    }
    expect(center.list("prj_1", ["pending", "running"])).toHaveLength(0);
  });

  it("首帧来自轨道回退字段（storyboardImagePath）时照常入队", () => {
    const db = makeTrackFixture({
      model: "generic-video::first-frame-default",
      trackStoryboardImagePath: "objects/legacy-first.png",
    });
    const center = new TaskCenter(db);

    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_1" },
      mode: "generate",
    });
    expect(result.task.type).toBe("prompt_generation");
  });

  it("不消费关键帧的格式（seedance_2）缺图不拦截", () => {
    const db = makeTrackFixture({ model: "generic-video::seedance-2-0" });
    const center = new TaskCenter(db);

    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_1" },
      mode: "generate",
    });
    expect(result.task.type).toBe("prompt_generation");
  });

  it("first_last_frame 模型缺尾帧时入队被拒绝", () => {
    const db = makeTrackFixture({
      model: "hailuo-minimax::MiniMax-Hailuo-02",
      firstImagePath: "objects/sb_1.png",
    });
    db.insert(providerConfigs)
      .values({
        id: "pc_hailuo",
        providerId: "hailuo-minimax",
        enabled: true,
        inputValues: { apiKey: "test" },
        enabledModels: ["MiniMax-Hailuo-02"],
      })
      .run();
    const center = new TaskCenter(db);

    try {
      enqueueObjectPromptGeneration(db, center, "prj_1", {
        target: { kind: "video_track", id: "trk_1" },
        mode: "generate",
      });
      throw new Error("expected video_track_keyframes_missing");
    } catch (error) {
      expect(error).toBeInstanceOf(PromptGenerationError);
      expect(error).toMatchObject({ code: "video_track_keyframes_missing" });
    }
  });

  it("入队后首帧图片被删除时，worker 起跑重查同一闭包并拒绝执行", async () => {
    const db = makeTrackFixture({
      model: "generic-video::first-frame-default",
      firstImagePath: "objects/sb_1.png",
    });
    const center = new TaskCenter(db);
    const result = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "video_track", id: "trk_1" },
      mode: "generate",
    });
    // 本地存储自愈会把已删除文件的对象回退为未生成（imagePath 清空）。
    db.update(storyboards).set({ imagePath: null }).where(eq(storyboards.id, "sb_1")).run();
    const videoFormatter = vi.fn();

    await expect(runObjectPromptGeneration(db, result.task, videoFormatter)).rejects.toMatchObject({
      code: "video_track_first_frame_missing",
    });
    expect(videoFormatter).not.toHaveBeenCalled();
  });
});

describe("走位依赖节点接线 (D-003/D-004, F02-003)", () => {
  function seedStoryboard(db: MuvkaDb, blocking: unknown) {
    insertEpisode(db);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        episode: 1,
        sceneNo: 1,
        order: 0,
        videoDesc: { visual: "空镜头", cameraMovement: "static" },
        blocking: blocking as never,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  it("D-003 (A-D1): blocking={} 不新增依赖节点，source 与既有行为一致（D-019 前提）", () => {
    const db = makeDb();
    seedStoryboard(db, {});
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    expect(resolved.manifest.nodes.map((node) => node.id)).not.toContain("blocking");
    expect(resolved.source).not.toContain("空间走位");
  });

  it("D-003 (A-D2): 合法非空 blocking 新增 blocking 依赖节点并把投影文本带入 source", () => {
    const db = makeDb();
    const blocking = {
      version: 1 as const,
      stage: { widthM: 10, depthM: 8 },
      actors: [{ id: "a1", assetId: null, label: "旁白者", x: 1, y: 1, facingDeg: 0 }],
      camera: {
        x: 0,
        y: 0,
        heightM: 1.5,
        facingDeg: 0,
        shotSize: "medium" as const,
        endPose: null,
      },
    };
    seedStoryboard(db, blocking);
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    expect(resolved.manifest.nodes.map((node) => node.id)).toContain("blocking");
    expect(resolved.source).toContain("空间走位");
    expect(resolved.source).toContain("旁白者");
  });

  it("D-004 (A-D3): 非法 blocking fail-closed，抛 prompt_blocking_invalid 且既有提示词未被覆盖", () => {
    const db = makeDb();
    seedStoryboard(db, { version: 1, stage: { widthM: 999 } }); // 越界 + 缺 camera
    db.update(storyboards)
      .set({ visualPrompt: "既有提示词" })
      .where(eq(storyboards.id, "sb_1"))
      .run();

    expect(() => resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" })).toThrow(
      expect.objectContaining({ code: "prompt_blocking_invalid" }),
    );
    const row = db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get();
    expect(row?.visualPrompt).toBe("既有提示词");
  });
});

describe("D-025 生成前依据预览 (previewObjectPromptBasis)", () => {
  function seedStoryboard(db: MuvkaDb, blocking: unknown) {
    insertEpisode(db);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        episode: 1,
        sceneNo: 1,
        order: 0,
        videoDesc: { visual: "空镜头", cameraMovement: "static" },
        blocking: blocking as never,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  it("与 resolveObjectPrompt 算出同一份 manifest/referenceMap，且不写库、不调用 LLM", () => {
    const db = makeDb();
    seedStoryboard(db, {});
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    llmCall.mockClear();
    const preview = previewObjectPromptBasis(db, "prj_1", { kind: "storyboard", id: "sb_1" });

    expect(preview.manifest).toEqual(resolved.manifest);
    expect(preview.referenceMap).toEqual(resolved.referenceMap);
    expect(preview.currentPromptFingerprint).toBe(promptFingerprint(resolved.currentPrompt));
    expect(llmCall).not.toHaveBeenCalled();
    // 纯读路径不写库：行自身的字段不受影响
    const row = db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get();
    expect(row?.visualPrompt).toBe("");
  });

  it("非空走位时 manifest 里的 blocking 节点带 detail（投影文本），供预览直接展示", () => {
    const db = makeDb();
    seedStoryboard(db, {
      version: 1,
      stage: { widthM: 10, depthM: 8 },
      actors: [{ id: "a1", assetId: null, label: "旁白者", x: 1, y: 1, facingDeg: 0 }],
      camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
    });
    const preview = previewObjectPromptBasis(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    const blockingNode = preview.manifest.nodes.find((node) => node.id === "blocking");
    expect(blockingNode?.detail).toContain("旁白者");
  });

  it("目标不存在时抛出与 resolveObjectPrompt 相同的 PromptGenerationError（同一代码路径）", () => {
    const db = makeDb();
    expect(() =>
      previewObjectPromptBasis(db, "prj_1", { kind: "storyboard", id: "sb_missing" }),
    ).toThrow(expect.objectContaining({ code: "prompt_target_not_found" }));
  });
});

function makeTestProfile(overrides: Partial<CapabilityProfile> = {}): CapabilityProfile {
  return {
    profileId: "prof_test",
    profileVersion: 1,
    provider: "generic-image",
    service: "generic_image",
    modelId: "default",
    modes: ["text"],
    promptStage: "creative_instruction",
    exclusiveModePairs: [],
    accountEnabled: true,
    health: { status: "healthy", checkedAtMs: Date.now() },
    constraints: {
      minDurationMs: 1000,
      maxDurationMs: 30000,
      maxImages: 4,
      maxVideos: 0,
      maxAudios: 0,
      maxTotalReferences: 4,
      audio: "none",
      resolutions: ["1920x1080"],
      aspectRatios: ["16:9"],
    },
    ...overrides,
  };
}

function makeTestPlanSlice(overrides: Partial<PlanSlice> = {}): PlanSlice {
  return {
    goal: "test goal",
    shotIds: [],
    groupIds: [],
    anchorIds: [],
    factIds: [],
    contextNotes: "",
    ...overrides,
  };
}

describe("C-05 生产编译路径 (compileProductionPrompt)", () => {
  it("通过 B compiler 编译 planSlice + manifest + profile 返回 GenerationSnapshot", () => {
    const planSlice = makeTestPlanSlice({
      goal: "生成主角特写镜头，展示角色身份特征",
      shotIds: ["shot_001"],
      groupIds: ["grp_001"],
      anchorIds: ["anchor_hero"],
      contextNotes: "主角为短发调查员林岚，深色风衣",
    });
    const manifest: MaterialManifest = {
      manifestId: "mft_001",
      planId: "plan_001",
      planRevision: 1,
      materials: [
        {
          materialId: "mat_hero",
          modality: "image",
          semanticRole: "identity",
          subjectIds: ["hero"],
          required: true,
          order: 0,
          contentHash: "abcd1234",
        },
      ],
    };
    const profile = makeTestProfile({
      profileId: "prof_img_v1",
      modes: ["text", "first", "reference"],
    });

    const snapshot = compileProductionPrompt(planSlice, manifest, profile);

    expect(snapshot).toBeDefined();
    expect(snapshot.snapshotId).toBeTruthy();
    // 模式由素材自动判定：带 identity 素材就走 `reference` 模式
    expect(snapshot.mode).toBe("reference");
    // `planRef` 未被覆盖时取自 manifest
    expect(snapshot.planRef).toMatchObject({ planId: "plan_001", revision: 1 });
    expect(snapshot.groupId).toBe("grp_001");
    expect(snapshot.profileRef).toMatchObject({ profileId: "prof_img_v1", profileVersion: 1 });
    expect(snapshot.prompt).toBeDefined();
    expect(snapshot.prompt.final).toContain("生成主角特写镜头");
    expect(snapshot.canonicalHash).toBeTruthy();
    expect(snapshot.canonicalHash).not.toBe("pending");
  });

  it("验证 compilation 返回的 snapshot 的 canonicalHash 是自洽的", () => {
    const planSlice = makeTestPlanSlice({
      goal: "生成场景广角镜头",
      groupIds: ["grp_002"],
    });
    const manifest: MaterialManifest = {
      manifestId: "mft_002",
      materials: [],
    };
    const profile = makeTestProfile({
      profileId: "prof_vid_v1",
      provider: "generic-video",
      service: "generic_video",
      modelId: "first-frame-default",
      modes: ["text", "first"],
      constraints: {
        minDurationMs: 1000,
        maxDurationMs: 60000,
        maxImages: 2,
        maxVideos: 0,
        maxAudios: 0,
        maxTotalReferences: 2,
        audio: "none",
        resolutions: ["1920x1080"],
        aspectRatios: ["16:9"],
      },
    });

    const snapshot = compileProductionPrompt(planSlice, manifest, profile);
    const recomputedHash = computeSnapshotCanonicalHash(snapshot);
    expect(snapshot.canonicalHash).toBe(recomputedHash);
  });

  it("legacy 旧路径 resolveObjectPrompt 不受 production 编译影响", () => {
    // 旧 `resolveObjectPrompt` 路径必须保持原样可用
    const legacyDb = makeDb();
    legacyDb
      .insert(assets)
      .values({
        id: "ast_legacy",
        projectId: "prj_1",
        type: "character",
        name: "Legacy角色",
        description: "传统路径角色",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const resolved = resolveObjectPrompt(legacyDb, "prj_1", { kind: "asset", id: "ast_legacy" });
    expect(resolved.manifest.closed).toBe(true);
    expect(resolved.source).toContain("图片画布必须是 16:9");
    expect(resolved.target).toMatchObject({ kind: "asset", id: "ast_legacy" });
  });

  it("prepareAndCompileProductionPrompt 合并 F→B 路径返回有效 snapshot", () => {
    const planSlice = makeTestPlanSlice({
      goal: "生成战斗场景",
      shotIds: ["shot_fight"],
      groupIds: ["grp_fight"],
    });
    const manifest: MaterialManifest = {
      manifestId: "mft_fight",
      materials: [],
    };
    const profile = makeTestProfile({
      profileId: "prof_fight",
      modes: ["text"],
    });

    const snapshot = prepareAndCompileProductionPrompt(planSlice, manifest, profile);
    expect(snapshot).toBeDefined();
    expect(snapshot.canonicalHash).toBeTruthy();
    expect(snapshot.prompt.final).toContain("战斗场景");
  });
});

describe("D-311 角色资产提示词带锚点与设定板标准", () => {
  beforeEach(() => {
    llmCall.mockReset();
  });

  it("B-311-ethnicity：user 消息带 visualSpec 族裔 / 服装锚点与 bio 年龄，并写明设定板标准", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_cx",
        projectId: "prj_1",
        type: "character",
        name: "程叙",
        description: "擅长资本运作与谈判的投资总监",
        prompt: "",
        structured: {
          visualSpec: {
            immutableTraits: ["东亚男性", "背头短发"],
            defaultCostume: ["深灰色西装", "丝绸领带"],
          },
        },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(characterBios)
      .values({ id: "bio_cx", projectId: "prj_1", name: "程叙", gender: "男", age: "34" })
      .run();
    llmCall.mockResolvedValue({
      text: "character design sheet, front view, side view, back view, 16:9 canvas, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await authorObjectPrompt(
      db,
      "prj_1",
      { kind: "asset", id: "ast_cx" },
      { traceOperationId: "op_cx" },
    );

    const input = llmCall.mock.calls[0]?.[0] as { messages: Array<{ content: string }> };
    const user = input.messages[0]?.content ?? "";
    expect(user).toContain("东亚男性");
    expect(user).toContain("34岁");
    expect(user).toContain("深灰色西装");
    expect(user).toContain("背头短发");
    expect(user).toMatch(/单人/);
    expect(user).toMatch(/面部特写/);
  });

  it("场景资产不带角色设定板标准", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_sc",
        projectId: "prj_1",
        type: "scene",
        name: "大厅",
        description: "空旷的大厅",
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    llmCall.mockResolvedValue({
      text: "scene concept, hero shot, no characters, 16:9 canvas",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await authorObjectPrompt(
      db,
      "prj_1",
      { kind: "asset", id: "ast_sc" },
      { traceOperationId: "op_sc" },
    );
    const input = llmCall.mock.calls[0]?.[0] as { messages: Array<{ content: string }> };
    expect(input.messages[0]?.content ?? "").not.toMatch(/面部特写/);
  });
});

describe("regression: 当前智能体从小说页委托服务端改写并保存提示词（2026-10-20）", () => {
  // 复盘：docs/fixlog/2026-10-20-agent-server-prompt-delegation.md。
  it("真实工具调用进入标准队列，worker 按已修改的角色来源保存结果", async () => {
    const { AgentSession, FrozenPrompt, buildAgentToolRegistry } = await import("@muvka/agent");
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "linwan",
        projectId: "prj_1",
        type: "character",
        name: "林晚",
        description: "东亚中国女性，黑色直发，深棕瞳孔",
        prompt: "旧版角色提示词",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const center = new TaskCenter(db);
    let queued: ReturnType<typeof enqueueObjectPromptGeneration> | undefined;
    const state: import("@muvka/agent").ProjectStateAccess = {
      read: async () => null,
      write: async () => null,
      searchMemory: async () => [],
      createTask: async () => null,
      cancelTask: async () => null,
      cancelAllTasks: async () => null,
      generateObjectPrompt: async (input) => {
        queued = enqueueObjectPromptGeneration(db, center, "prj_1", input);
        return { taskId: queued.task.id, state: queued.task.state };
      },
    };
    const responses: import("@muvka/agent").LlmResponse[] = [
      {
        text: "",
        toolCalls: [
          {
            id: "prompt-call",
            name: "generate_object_prompt",
            arguments: { target: { kind: "asset", id: "linwan" }, mode: "regenerate" },
          },
        ],
        usage: { promptTokens: 0, completionTokens: 0 },
      },
      { text: "已提交修改任务。", toolCalls: [], usage: { promptTokens: 0, completionTokens: 0 } },
    ];
    const session = new AgentSession({
      sessionId: "delegation",
      projectId: "prj_1",
      model: "mock::text",
      prompt: new FrozenPrompt({
        rolePrompt: "Assistant",
        basePrompt: "Delegate prompt revisions",
        skillsIndex: [],
      }),
      tools: buildAgentToolRegistry(),
      skills: { find: () => undefined, index: () => [], all: () => [] },
      state,
      llm: {
        call: async () => {
          const response = responses.shift();
          if (!response) throw new Error("script exhausted");
          return response;
        },
      },
    });
    await session.send("只修林晚这张主卡，其余不变", { surface: "novel" });
    expect(queued?.task.type).toBe("prompt_generation");
    expect(db.select().from(assets).get()?.prompt).toBe("旧版角色提示词");
    llmCall.mockReset();
    llmCall.mockResolvedValue({
      text: "character design sheet, East Asian Chinese woman, straight black hair, dark brown eyes, front side back views, 16:9 canvas, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await runObjectPromptGeneration(db, queued!.task, async () => undefined);
    expect(llmCall.mock.calls[0]?.[0].messages[0].content).toContain("东亚中国女性");
    expect(db.select().from(assets).get()?.prompt).toContain("East Asian Chinese woman");
    expect(db.select().from(assets).get()?.promptStatus).toBe("authored");
  });
});

describe("composeRefinePrompt（D-708）", () => {
  const lighting: LightingSpec = {
    version: 1,
    preset: "custom",
    key: { direction: "front_left", height: "high", quality: "soft" },
    rim: null,
    colorTempK: 5600,
    contrast: "low",
  };

  it("inpaint：用户文本原样嵌入，追加固定的局部约束", () => {
    const prompt = '把雨衣改成红色，保留 {braces} 与 "引号"';
    expect(composeRefinePrompt({ mode: "inpaint", prompt })).toBe(
      `${prompt}

Only change the masked region. Match the surrounding lighting, perspective, texture and art style.`,
    );
  });

  it("mark_edit 有标记：标注图在前，sourceIncluded 时追加原图说明", () => {
    const base = { mode: "mark_edit", instruction: "把杯子移到桌子左边", hasMarkup: true } as const;
    const withoutSource = composeRefinePrompt({ ...base, sourceIncluded: false });
    expect(withoutSource).toBe(
      "Picture 1 shows the image with edit annotations. Apply exactly these edits: 把杯子移到桌子左边. Remove every annotation mark (strokes, arrows, text labels) from the result. Keep everything that is not annotated unchanged.",
    );
    expect(composeRefinePrompt({ ...base, sourceIncluded: true })).toBe(
      `${withoutSource} Picture 2 is the original image without annotations.`,
    );
  });

  it("mark_edit 无标记：只给指令与保持不变的约束", () => {
    expect(
      composeRefinePrompt({
        mode: "mark_edit",
        instruction: "make it night",
        hasMarkup: false,
        sourceIncluded: false,
      }),
    ).toBe("Edit the reference image: make it night. Keep everything else unchanged.");
  });

  it("view_relight：嵌入英文光影投影，不改构图与角色", () => {
    expect(composeRefinePrompt({ mode: "view_relight", lighting })).toBe(
      `Relight the reference image without changing composition, characters, poses, costume or camera. Lighting: ${projectLightingToPromptText(lighting, "en")}`,
    );
  });

  it("三模式同输入同字节", () => {
    const inputs = [
      { mode: "inpaint", prompt: "a" },
      { mode: "mark_edit", instruction: "b", hasMarkup: true, sourceIncluded: true },
      { mode: "view_relight", lighting },
    ] as const;
    for (const input of inputs) {
      expect(composeRefinePrompt(input)).toBe(composeRefinePrompt(structuredClone(input)));
    }
  });
});

describe("视角与场景光影基准的提示词清单节点 (D-713/D-714)", () => {
  const VIEW = {
    version: 1 as const,
    azimuthDeg: 45,
    elevationDeg: 15,
    shotSize: "medium" as const,
    lensMm: 50 as const,
  };
  const LIGHTING: LightingSpec = {
    version: 1,
    preset: "golden_hour",
    key: { direction: "back_right", height: "low", quality: "medium" },
    rim: { side: "right", strength: "subtle" },
    colorTempK: 3200,
    contrast: "medium",
  };

  function seedBase(db: MuvkaDb, type = "character") {
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type,
        name: type === "scene" ? "旧车站" : "林岚",
        description: "短发，深色风衣",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  function seedDerived(db: MuvkaDb, kind: string, viewSpec: string | null, usageScenario = "") {
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind,
        name: "右前视角",
        usageScenario,
        viewSpec,
        createdAt: 1,
      })
      .run();
  }
  const resolveDerived = (db: MuvkaDb) =>
    resolveObjectPrompt(db, "prj_1", { kind: "derived_asset", id: "drv_1" });

  it("D-713: 视角行新增 view_spec 节点并把确定性视角文本带入 source，且不回落三视图模板", () => {
    const db = makeDb();
    seedBase(db);
    seedDerived(db, "pose", canonicalJsonStringify(VIEW));
    const resolved = resolveDerived(db);
    const node = resolved.manifest.nodes.find((item) => item.id === "view_spec");
    expect(node).toMatchObject({ source: "derived_assets:view_spec", requirement: "required" });
    expect(resolved.manifest.receipts.find((item) => item.nodeId === "view_spec")).toMatchObject({
      consumption: ["constrain"],
    });
    const text = projectViewAngleToPromptText(VIEW, "zh");
    expect(resolved.source).toContain(`视角（确定性输入，直接采用不得重新解释）：${text}`);
    expect(resolved.source.endsWith(text)).toBe(true);
    expect(resolved.source).not.toContain(DERIVED_TEMPLATE_DEFAULTS.pose);
  });

  it("D-713: 视角改变使 view_spec 指纹与清单指纹变化", () => {
    const db = makeDb();
    seedBase(db);
    seedDerived(db, "pose", canonicalJsonStringify(VIEW));
    const before = resolveDerived(db);
    db.update(derivedAssets)
      .set({ viewSpec: canonicalJsonStringify({ ...VIEW, azimuthDeg: -90 }) })
      .where(eq(derivedAssets.id, "drv_1"))
      .run();
    const after = resolveDerived(db);
    expect(after.manifest.fingerprint).not.toBe(before.manifest.fingerprint);
    const pick = (value: typeof before) =>
      value.manifest.nodes.find((item) => item.id === "view_spec")?.fingerprint;
    expect(pick(after)).not.toBe(pick(before));
  });

  it("D-713: 无视角的既有三视图行清单与 source 保持不变，仍用 pose 模板", () => {
    const db = makeDb();
    seedBase(db);
    seedDerived(db, "pose", null);
    const resolved = resolveDerived(db);
    expect(resolved.manifest.nodes.map((node) => node.id)).not.toContain("view_spec");
    expect(resolved.source).not.toContain("视角（确定性输入");
    expect(resolved.source).toContain(DERIVED_TEMPLATE_DEFAULTS.pose);
  });

  it("D-713: 存库视角非法时失败关闭，不回退成无视角", () => {
    const db = makeDb();
    seedBase(db);
    seedDerived(db, "pose", JSON.stringify({ version: 1, azimuthDeg: 40 }));
    expect(() => resolveDerived(db)).toThrow(
      expect.objectContaining({ code: "prompt_view_spec_invalid" }),
    );
  });

  describe("场景光影基准", () => {
    function seedScene(db: MuvkaDb, lightingBaseline: string | null) {
      insertEpisode(db);
      db.insert(assets)
        .values({
          id: "ast_scene",
          projectId: "prj_1",
          type: "scene",
          name: "旧车站",
          description: "候车厅",
          lightingBaseline,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(storyboards)
        .values({
          id: "sb_1",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 1,
          order: 0,
          videoDesc: { visual: "空镜头", cameraMovement: "static" },
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(storyboardAssets)
        .values({
          id: "sba_1",
          projectId: "prj_1",
          storyboardId: "sb_1",
          assetId: "ast_scene",
          assetKind: "asset",
          order: 0,
        })
        .run();
    }
    const resolveBoard = (db: MuvkaDb) =>
      resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });

    it("D-714: 引用场景设置了基准时，分镜清单带 scene_lighting 节点与来源串", () => {
      const db = makeDb();
      seedScene(db, canonicalJsonStringify(LIGHTING));
      const resolved = resolveBoard(db);
      const ids = resolved.manifest.nodes.map((node) => node.id);
      expect(ids).toContain("scene_lighting");
      const text = projectLightingToPromptText(LIGHTING, "zh");
      expect(resolved.source).toContain(
        `场景光影基准（确定性输入，直接采用不得重新解释）：旧车站：${text}`,
      );
    });

    it("D-714: 未设置基准时不加节点，修改基准使清单指纹变化", () => {
      const db = makeDb();
      seedScene(db, null);
      const plain = resolveBoard(db);
      expect(plain.manifest.nodes.map((node) => node.id)).not.toContain("scene_lighting");
      expect(plain.source).not.toContain("场景光影基准");

      db.update(assets)
        .set({ lightingBaseline: canonicalJsonStringify(LIGHTING) })
        .where(eq(assets.id, "ast_scene"))
        .run();
      const first = resolveBoard(db);
      expect(first.manifest.fingerprint).not.toBe(plain.manifest.fingerprint);
      db.update(assets)
        .set({
          lightingBaseline: canonicalJsonStringify({ ...LIGHTING, colorTempK: 5600 }),
        })
        .where(eq(assets.id, "ast_scene"))
        .run();
      expect(resolveBoard(db).manifest.fingerprint).not.toBe(first.manifest.fingerprint);
    });

    it("D-714: 经衍生资产引用到的场景基准同样被取回，非场景资产的列被忽略", () => {
      const db = makeDb();
      seedScene(db, canonicalJsonStringify(LIGHTING));
      db.insert(derivedAssets)
        .values({
          id: "drv_scene",
          projectId: "prj_1",
          baseAssetId: "ast_scene",
          kind: "pose",
          name: "俯视",
          createdAt: 1,
        })
        .run();
      db.update(storyboardAssets)
        .set({ assetId: "drv_scene", assetKind: "derived_asset" })
        .where(eq(storyboardAssets.id, "sba_1"))
        .run();
      expect(resolveBoard(db).manifest.nodes.map((node) => node.id)).toContain("scene_lighting");

      db.update(assets).set({ type: "prop" }).where(eq(assets.id, "ast_scene")).run();
      expect(resolveBoard(db).manifest.nodes.map((node) => node.id)).not.toContain(
        "scene_lighting",
      );
    });

    it("D-714: 存库基准非法时分镜失败关闭", () => {
      const db = makeDb();
      seedScene(db, JSON.stringify({ version: 1, colorTempK: 1 }));
      expect(() => resolveBoard(db)).toThrow(
        expect.objectContaining({ code: "prompt_lighting_invalid" }),
      );
    });

    it("D-714: 场景资产自身的提示词清单同样取回基准，其他类型与未设置保持不变", () => {
      const db = makeDb();
      seedScene(db, canonicalJsonStringify(LIGHTING));
      const withBaseline = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_scene" });
      expect(withBaseline.manifest.nodes.map((node) => node.id)).toContain("scene_lighting");
      expect(withBaseline.source).toContain(
        `场景光影基准（确定性输入，直接采用不得重新解释）：旧车站：${projectLightingToPromptText(LIGHTING, "zh")}`,
      );
      db.update(assets).set({ lightingBaseline: null }).where(eq(assets.id, "ast_scene")).run();
      const cleared = resolveObjectPrompt(db, "prj_1", { kind: "asset", id: "ast_scene" });
      expect(cleared.manifest.nodes.map((node) => node.id)).not.toContain("scene_lighting");
      expect(cleared.source).not.toContain("场景光影基准");
    });
  });
});
