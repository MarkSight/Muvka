import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  providerConfigs,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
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
  PromptGenerationError,
  enqueueObjectPromptGeneration,
  resolveObjectPrompt,
  runObjectPromptGeneration,
} from "./promptGeneration";

function makeDb(): MarkArtLandDb {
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
      defaultTextModel: "openai-compatible::custom",
      defaultImageModel: "generic-image::default",
      defaultVideoModel: "generic-video::first-frame-default",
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

function insertEpisode(db: MarkArtLandDb) {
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

  it("regression: 资产和衍生资产提示词拒绝保存旧画幅指令（2026-06-23）", async () => {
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
    // 违约输出会触发一次修复轮（20260701），两次都违约才允许整任务失败。
    llmCall.mockResolvedValue({
      text: "character design sheet, aspect ratio 4:1, front side back views, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    await expect(
      runObjectPromptGeneration(db, assetTask.task, async () => undefined),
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
    await expect(
      runObjectPromptGeneration(db, derivedTask.task, async () => undefined),
    ).rejects.toMatchObject({ code: "prompt_invalid_asset_aspect" });
    expect(db.select().from(derivedAssets).where(eq(derivedAssets.id, "drv_1")).get()?.prompt).toBe(
      "",
    );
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
    // Batch storyboard authoring shifts each row's dependency manifest (a new
    // same-scene sibling changes siblings' fingerprints). The worker generates
    // against the CURRENT dependencies, so enqueue-time dependency drift must
    // NOT abort the task. Previously it threw prompt_dependency_changed with
    // maxRetries:0, silently dropping whole batches.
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
    // A dependency (the asset's own source description) changes AFTER enqueue —
    // the dependency manifest fingerprint no longer matches the enqueue snapshot.
    db.update(assets).set({ description: "崭新的黄铜油灯，灯芯雪白" }).run();
    llmCall.mockResolvedValue({
      text: "prop design sheet, polished brass oil lamp, white wick, no text",
      toolCalls: [],
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await runObjectPromptGeneration(db, result.task, async () => undefined);
    // It regenerated against the CURRENT dependency rather than failing.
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
    // Real-data shape: the row links a DERIVED variant ("背包版", base "王大锤")
    // while the facts mention the character by base name "王大锤". The stored
    // prompt must bind that name to the canonical @[asset:ID], never leak the
    // plain name, and never store the delivery-only @图N token nor the corrupted
    // "@图1 为@图1角色" label.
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
    // The model references the character by its base name — exactly the leak the
    // old @图N + name-string scheme could not bind.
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
    });
    expect(db.select().from(videoTracks).get()?.prompt).toBe(
      "deterministic formatted video prompt",
    );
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
  }) {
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

  it("first_frame 模型缺首帧图片时入队被拒绝，不创建注定失败的任务", () => {
    const db = makeTrackFixture({ model: "generic-video::first-frame-default" });
    const center = new TaskCenter(db);

    expect(() =>
      enqueueObjectPromptGeneration(db, center, "prj_1", {
        target: { kind: "video_track", id: "trk_1" },
        mode: "generate",
      }),
    ).toThrowError(expect.objectContaining({ code: "video_track_first_frame_missing" }) as Error);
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

    expect(() =>
      enqueueObjectPromptGeneration(db, center, "prj_1", {
        target: { kind: "video_track", id: "trk_1" },
        mode: "generate",
      }),
    ).toThrowError(expect.objectContaining({ code: "video_track_keyframes_missing" }) as Error);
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
