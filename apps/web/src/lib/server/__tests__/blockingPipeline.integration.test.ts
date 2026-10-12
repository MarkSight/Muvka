/**
 * 走位（blocking）接入提示词生成管线的端到端回归：投影 → 依赖闭包 → 指纹 → 提交校验，
 * 中间不 mock 边界，各条用例分别锁 D-019 / D-003 / D-004 / D-008 / D-005 / D-006 / D-007 的约定。
 *
 * golden 说明：第 1 条用例的 source 模板与 JSON 字符串是「无引用 + 无走位」时的原文基线，
 * 取自接入走位之前的实现（D-019 baseline lock）；改提示词模板必须同步更新这里。
 * 库用内存 sqlite 加真实迁移，LLM 由模块级 mock 顶替（`buildRecordingLlmClient`）。
 */

import { join } from "node:path";
import {
  type MarkArtLandDb,
  assets,
  createDb,
  projects,
  providerConfigs,
  runMigrations,
  scriptEpisodes,
  storyboards,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const llmCall = vi.fn();
vi.mock("../llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm")>();
  return { ...actual, buildRecordingLlmClient: () => ({ call: llmCall }) };
});

import {
  PromptGenerationError,
  enqueueObjectPromptGeneration,
  resolveObjectPrompt,
  runObjectPromptGeneration,
} from "../promptGeneration";

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Blocking pipeline fixture",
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
    ])
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "第一集",
      content: "主角进入车站并发现目标。",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

function seedStoryboard(db: MarkArtLandDb, blocking: unknown, id = "sb_1") {
  db.insert(storyboards)
    .values({
      id,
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

const populatedBlocking = {
  version: 1 as const,
  stage: { widthM: 10, depthM: 8 },
  actors: [{ id: "a1", assetId: null, label: "旁白者", x: 1, y: 1, facingDeg: 0 }],
  camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium" as const, endPose: null },
};

/**
 * D-019 基线锁定：这是 `resolveObjectPrompt` 分镜分支在无引用情况下的 `source` 原文模板。
 * 无引用护栏属于当前提示词契约的一部分，所以 `blocking = {}` 的行必须仍然产出这个形状，
 * 且不带任何 blocking 节点。
 */
function preBlockingFeatureSource(args: {
  refsText: string;
  storyboardFactsJson: string;
  siblingsJson: string;
  episodeJson: string;
}): string {
  const referenceRule =
    args.refsText === "无"
      ? "当前分镜没有引用映射；禁止输出任何 @图N 标记，也不要虚构或猜测引用对象。"
      : "关联对象必须在引用前缀和正文使用相同的 @图N 标记，正文不得用名称替代标记；脚本里出现引用映射中的角色名（含其基础身份名）时，一律改用对应 @图N。";
  return `只生成当前分镜的图片提示词，不得加入父剧本或其他镜头中当前行没有的事件。不得输出对白、字幕、水印、音乐或解释。${referenceRule}\n引用映射：${args.refsText}\n当前分镜：${args.storyboardFactsJson}\n同场连续性：${args.siblingsJson}\n父剧本仅用于一致性校验：${args.episodeJson}`;
}

describe("blocking pipeline integration (E03-F01-001, no mocked boundary between projection and dependency closure)", () => {
  beforeEach(() => {
    llmCall.mockReset();
  });

  it("(1) D-019 baseline lock: blocking={} produces the exact pre-feature source and no blocking node", () => {
    const db = makeDb();
    seedStoryboard(db, {});
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });

    expect(resolved.manifest.nodes.map((n) => n.id)).not.toContain("blocking");
    expect(resolved.source).toBe(
      preBlockingFeatureSource({
        refsText: "无",
        storyboardFactsJson:
          '{"durationSec":3,"id":"sb_1","order":0,"sceneNo":1,"videoDesc":{"assetIds":[],"axisNote":"","cameraIntensity":"medium","cameraMovement":"static","cameraPosition":"","characterAction":"","emotion":"","lighting":"","motionRegions":[],"scene":"","shotSize":"medium","soundEffects":[],"visual":"空镜头"}}',
        siblingsJson: "[]",
        episodeJson: '{"content":"主角进入车站并发现目标。","structured":{}}',
      }),
    );
  });

  it("(2) D-003 non-empty blocking adds a dependency node and changes the manifest fingerprint", () => {
    const db = makeDb();
    seedStoryboard(db, {});
    const empty = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });

    db.update(storyboards)
      .set({ blocking: populatedBlocking as never })
      .where(eq(storyboards.id, "sb_1"))
      .run();
    const populated = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });

    expect(populated.manifest.nodes.map((n) => n.id)).toContain("blocking");
    expect(populated.manifest.fingerprint).not.toBe(empty.manifest.fingerprint);
    expect(populated.source).toContain("空间走位");
  });

  it("(3) D-004 invalid blocking fails closed without overwriting the existing prompt", () => {
    const db = makeDb();
    seedStoryboard(db, { version: 1, stage: { widthM: 999 } });
    db.update(storyboards)
      .set({ visualPrompt: "既有提示词" })
      .where(eq(storyboards.id, "sb_1"))
      .run();

    let caught: unknown;
    try {
      resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PromptGenerationError);
    expect((caught as PromptGenerationError).code).toBe("prompt_blocking_invalid");
    const row = db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get();
    expect(row?.visualPrompt).toBe("既有提示词");
  });

  it("(4) D-008 a blocking change that lands while the worker is mid-flight is rejected at commit, not silently applied", async () => {
    const db = makeDb();
    seedStoryboard(db, {});
    const center = new TaskCenter(db);
    const enqueued = enqueueObjectPromptGeneration(db, center, "prj_1", {
      target: { kind: "storyboard", id: "sb_1" },
      mode: "generate",
    });
    // worker 在任务开始时拍下 `before` 快照，然后才调 LLM。这里模拟依赖在这次在途调用
    // 过程中漂移（补上了 blocking）——提交时比较
    // `latest.manifest.fingerprint !== before.manifest.fingerprint` 正是要抓这个。
    // 若在任务开始前就改，`before` 里已经是漂移后的值，就什么都证明不了。
    llmCall.mockImplementation(async () => {
      db.update(storyboards)
        .set({ blocking: populatedBlocking as never })
        .where(eq(storyboards.id, "sb_1"))
        .run();
      return {
        text: "一段有效的分镜图片提示词描述内容",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1 },
      };
    });
    await expect(
      runObjectPromptGeneration(db, enqueued.task, async () => undefined),
    ).rejects.toMatchObject({ code: "prompt_concurrent_change" });
    const row = db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get();
    expect(row?.visualPrompt).toBe(""); // 被拒绝的提交没有写入提示词
  });

  it("(5) D-005 determinism: two resolutions of the same populated blocking are byte-identical", () => {
    const db = makeDb();
    seedStoryboard(db, populatedBlocking);
    const first = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    const second = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    expect(first.source).toBe(second.source);
    expect(first.manifest.fingerprint).toBe(second.manifest.fingerprint);
  });

  it("(6) D-006 A-D5/A-D6 camera-merge branches both reach the source text", () => {
    const db = makeDb();
    seedStoryboard(db, {
      ...populatedBlocking,
      camera: { ...populatedBlocking.camera, endPose: { x: 5, y: 5, heightM: 2, facingDeg: 90 } },
    });
    db.update(storyboards)
      .set({ videoDesc: { visual: "空镜头", cameraMovement: "pan_left" } })
      .where(eq(storyboards.id, "sb_1"))
      .run();
    const moving = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    expect(moving.source).toContain("移动至");
    expect(moving.source).toContain("左摇");

    db.update(storyboards)
      .set({ videoDesc: { visual: "空镜头", cameraMovement: "static" } })
      .where(eq(storyboards.id, "sb_1"))
      .run();
    const staticOverride = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    expect(staticOverride.source).toContain("已被忽略");
    expect(staticOverride.source).not.toContain("移动至");
  });

  it("(7) D-007 an actor referencing a deleted asset degrades to its plain-text label, not a thrown error", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_temp",
        projectId: "prj_1",
        type: "character",
        name: "临时角色",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.delete(assets).where(eq(assets.id, "ast_temp")).run(); // 让引用悬空
    seedStoryboard(db, {
      ...populatedBlocking,
      actors: [{ id: "a1", assetId: "ast_temp", label: "备用名称", x: 0, y: 0, facingDeg: 0 }],
    });
    const resolved = resolveObjectPrompt(db, "prj_1", { kind: "storyboard", id: "sb_1" });
    expect(resolved.source).toContain("备用名称");
  });
});
