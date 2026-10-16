/**
 * 创作文档任务（`creativeDocumentTasks`）的契约回归：语义计划边界、任务入队与写守卫、
 * FlowGuard 契约，以及后台技能的目标工作区。
 *
 * 跨层：任务入队与执行 → `dataObjects/creativePlanCommands` 的 envelope →
 * `flowGuardConfig` 的规则 → `@markartland/tasks` 的 TaskCenter → 真实 sqlite（跑真实迁移）。
 * 真实依赖：真实表与真实 TaskCenter；计划 fixture 取 `packages/shared` 的 `comicDramaPlan`。
 * 替身：只有技能 runner 由用例注入（`vi.fn`），provider 与 LLM 都不参与。
 * 时间控制：行时间戳固定为 1 或集号；等待与中断语义用显式 promise 与 AbortSignal 表达，不 sleep。
 */
import { join } from "node:path";
import {
  assets,
  chapterEvents,
  chapters,
  createDb,
  derivedAssets,
  episodeProductionWorkspaces,
  novels,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { comicDramaPlan } from "../../../../../packages/shared/src/__tests__/fixtures/creativePlanFixtures.js";
import {
  CreativeDocumentTaskError,
  commitProductionPlanBatch,
  commitProductionPlanProposal,
  enqueueClipPlanGeneration,
  enqueueCreativeDocumentGeneration,
  parseProductionPlanProposal,
  runCreativeDocumentGeneration,
  storyboardMaxShots,
  validateProductionPlanProposal,
} from "./creativeDocumentTasks";
import { createOperationContext } from "./dataObjects/contracts";
import { PLAN_ENVELOPE_FORMAT } from "./dataObjects/creativePlanCommands";
import { flowGuardRules } from "./flowGuardConfig";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Project",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(novels)
    .values({
      id: "nvl_1",
      projectId: "prj_1",
      title: "Novel",
      author: "",
      sourcePath: null,
      mode: "import",
      idea: "",
      styleId: "",
      setup: {},
      status: "draft",
      createdAt: 1,
    })
    .run();
  db.insert(chapters)
    .values({
      id: "chp_1",
      novelId: "nvl_1",
      projectId: "prj_1",
      index: 0,
      title: "Chapter",
      content: "chapter",
      wordCount: 7,
    })
    .run();
  db.insert(chapterEvents)
    .values({
      id: "evt_1",
      projectId: "prj_1",
      chapterId: "chp_1",
      order: 0,
      chapterTitle: "Chapter",
      characters: [],
      coreEvent: "event",
    })
    .run();
  return db;
}

function insertWorkspace(
  db: ReturnType<typeof makeDb>,
  kind: "skeleton" | "strategy",
  content: string,
) {
  db.insert(scriptWorkspaces)
    .values({
      id: `sws_${kind}`,
      projectId: "prj_1",
      kind,
      content,
      updatedAt: 1,
    })
    .run();
}

function insertEpisode(
  db: ReturnType<typeof makeDb>,
  id: string,
  episode: number,
  content: string,
) {
  db.insert(scriptEpisodes)
    .values({
      id,
      projectId: "prj_1",
      episode,
      name: `EP${episode}`,
      content,
      createdAt: episode,
      updatedAt: episode,
    })
    .run();
}

function originalPlan() {
  const base = comicDramaPlan();
  return {
    ...base,
    projectId: "prj_1",
    planId: "plan_original_1",
    brief: {
      ...base.brief,
      source: { kind: "idea" },
      idea: "原创：车站重逢后两姐妹交换身份",
    },
    anchors: [],
    groups: [{ ...base.groups[0], anchorIds: [] }],
  };
}

describe("production_v1 semantic plan boundary", () => {
  it("accepts an original idea without legacy chapter events or long documents", () => {
    const db = makeDb();
    db.delete(chapterEvents).run();

    const result = validateProductionPlanProposal(db, "prj_1", originalPlan());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.source).toBe("idea");
    expect(result.value.sourceChapterIds).toEqual([]);
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(0);
  });

  it("rejects malformed or unavailable adaptation references before commit", () => {
    const db = makeDb();
    const malformed = parseProductionPlanProposal({ format: "creative_plan_v1" });
    expect(malformed).toMatchObject({ ok: false, code: "invalid_input" });

    const missingNovel = comicDramaPlan({
      projectId: "prj_1",
      planId: "plan_missing_novel",
      anchors: [],
      groups: [{ ...comicDramaPlan().groups[0], anchorIds: [] }],
      brief: {
        ...comicDramaPlan().brief,
        source: { kind: "novel", novelId: "nvl_missing", chapterIds: [] },
      },
    });
    const result = validateProductionPlanProposal(db, "prj_1", missingNovel);
    expect(result).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(0);
  });

  it("commits a complete structured batch idempotently without a Markdown double write", () => {
    const db = makeDb();
    const context = createOperationContext({
      projectId: "prj_1",
      actor: "agent",
      source: "agent_tool",
      operationId: "op_plan_commit",
    });
    const first = commitProductionPlanBatch(db, context, {
      batchId: "batch_plan_1",
      requestId: "req_plan_1",
      proposal: { plan: originalPlan() },
    });
    expect(first.ok).toBe(true);
    const workspace = db.select().from(scriptWorkspaces).get();
    expect(workspace?.kind).toBe("clip_plan");
    // 不做 Markdown 双写：content 只放稳定的 envelope 格式标记（让旧 envelope 的版本快照仍然可用），
    // 绝不放序列化后的计划副本。
    expect(workspace?.content).toBe(PLAN_ENVELOPE_FORMAT);
    expect(workspace?.structured).toMatchObject({
      format: "creative_plan_v1",
      plan: { planId: "plan_original_1" },
    });

    const replay = commitProductionPlanBatch(db, context, {
      batchId: "batch_plan_1",
      requestId: "req_plan_1",
      proposal: { plan: originalPlan() },
    });
    expect(replay).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(1);
  });
});

describe("creative document task contract", () => {
  it("routes clip plan generation to the clip-plan skill", () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "skeleton");
    const result = enqueueClipPlanGeneration(db, new TaskCenter(db), "prj_1", { count: 1 });

    expect(result.task.payload).toMatchObject({ target: "clip_plan", skill: "promo-clip-plan" });
  });

  // 码字面量是三重契约：API 响应体的 `error`、客户端白话表的键、守卫的扫描结果。钉住它，
  // 改名时才不会出现「服务端换了名字、客户端还在认旧码」这种两边都绿、线上却显示通用文案的漂移。
  it("片段计划缺完整骨架时两条入队入口抛同一个码 clip_plan_skeleton_required", () => {
    const db = makeDb();
    const center = new TaskCenter(db);

    try {
      enqueueClipPlanGeneration(db, center, "prj_1", { count: 1 });
      throw new Error("expected clip_plan_skeleton_required");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "clip_plan_skeleton_required", status: 409 });
    }

    try {
      enqueueCreativeDocumentGeneration(db, center, "prj_1", { target: "clip_plan" });
      throw new Error("expected clip_plan_skeleton_required");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "clip_plan_skeleton_required", status: 409 });
    }
  });

  it("regression: 空故事骨架一键生成进入任务中心且重复点击复用活动任务（20260623-空缺创作文档一键生成.md）", () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "");
    const center = new TaskCenter(db);

    const first = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "skeleton",
    });
    const second = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "skeleton",
    });

    expect(first.task).toMatchObject({
      type: "creative_document_generation",
      state: "pending",
      maxRetries: 0,
      payload: { target: "skeleton", skill: "story-skeleton" },
    });
    expect(second.reused).toBe(true);
    expect(second.task.id).toBe(first.task.id);
  });

  it("已有内容拒绝进入首次生成流程", () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "existing");

    try {
      enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
        target: "skeleton",
      });
      throw new Error("expected content_exists");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "content_exists", status: 409 });
    }
  });

  it("生成下一集优先填充最早空分集，否则使用下一可用集号", () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "skeleton");
    insertWorkspace(db, "strategy", "strategy");
    insertEpisode(db, "sep_1", 1, "done");
    insertEpisode(db, "sep_2", 2, "");
    const center = new TaskCenter(db);

    const fillEmpty = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "episode_script",
    });
    expect(fillEmpty.task).toMatchObject({
      relatedObject: { kind: "script_episode", id: "sep_2" },
      payload: { episodeId: "sep_2", episodeNumber: 2 },
    });

    center.cancel(fillEmpty.task.id);
    db.update(scriptEpisodes).set({ content: "done" }).where(eq(scriptEpisodes.id, "sep_2")).run();
    const next = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "episode_script",
    });
    expect(next.task.payload).toMatchObject({ episodeNumber: 3 });
  });

  it("下一集任务等待期间出现真实空分集行时仍复用同一集的活动任务", () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "skeleton");
    insertWorkspace(db, "strategy", "strategy");
    insertEpisode(db, "sep_1", 1, "done");
    const center = new TaskCenter(db);
    const first = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "episode_script",
    });
    insertEpisode(db, "sep_2", 2, "");

    const second = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "episode_script",
    });

    expect(first.task.payload).toMatchObject({ episodeNumber: 2 });
    expect(second).toMatchObject({ reused: true, task: { id: first.task.id } });
  });

  it("任务等待期间已有内容时直接结束，不调用模型也不覆盖", async () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "");
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "skeleton",
    });
    db.update(scriptWorkspaces)
      .set({ content: "manual content" })
      .where(eq(scriptWorkspaces.id, "sws_skeleton"))
      .run();
    const runner = vi.fn();

    await runCreativeDocumentGeneration(db, result.task, new AbortController().signal, runner);

    expect(runner).not.toHaveBeenCalled();
    expect(db.select().from(scriptWorkspaces).get()?.content).toBe("manual content");
  });

  it("后台 Skill 只允许写入目标空 owner，成功后必须验证真实内容", async () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "complete skeleton");
    insertWorkspace(db, "strategy", "");
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "strategy",
    });

    await runCreativeDocumentGeneration(
      db,
      result.task,
      new AbortController().signal,
      async ({ writeGuard }) => {
        expect(writeGuard("script_workspace", { kind: "skeleton" })).toBe(
          "background_generation_write_out_of_scope",
        );
        expect(writeGuard("script_workspace", { kind: "strategy" })).toBeNull();
        db.update(scriptWorkspaces)
          .set({ content: "generated strategy" })
          .where(eq(scriptWorkspaces.id, "sws_strategy"))
          .run();
      },
    );

    expect(
      db.select().from(scriptWorkspaces).where(eq(scriptWorkspaces.kind, "strategy")).get()
        ?.content,
    ).toBe("generated strategy");
  });

  it("分镜表只有结构化行而没有人读工作区时不得声称完成", async () => {
    const db = makeDb();
    insertEpisode(db, "sep_1", 1, "script");
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_plan",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "plan",
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        assetId: "ast_1",
        assetKind: "asset",
        createdAt: 1,
      })
      .run();
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "storyboard_table",
      episodeId: "sep_1",
    });

    await expect(
      runCreativeDocumentGeneration(
        db,
        result.task,
        new AbortController().signal,
        async ({ writeGuard }) => {
          expect(
            writeGuard("storyboards", {
              scriptEpisodeId: "sep_1",
              rows: [{ visualPrompt: "shot" }],
            }),
          ).toBeNull();
          db.insert(storyboards)
            .values({
              id: "stb_1",
              projectId: "prj_1",
              scriptEpisodeId: "sep_1",
              episode: 1,
              order: 0,
              visualPrompt: "shot",
              createdAt: 1,
              updatedAt: 1,
            })
            .run();
        },
      ),
    ).rejects.toMatchObject({ code: "generated_content_missing" });
  });
});

describe("regression: 衍生资产分析只能靠聊天代理自觉走技能，无确定性入口（20260702-衍生资产确定性任务入口）", () => {
  /** 一集（剧本+导演计划）+ 一个已链接的基础资产：衍生资产分析的最小前置现场。 */
  function makeDerivedFixture(db: ReturnType<typeof makeDb>) {
    insertEpisode(db, "sep_1", 1, "主角进入车站并发现目标。");
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_plan",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "⑦衍生资产预划：林岚·夜行装",
        updatedAt: 1,
      })
      .run();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "林岚",
        description: "调查员",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_base",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        assetId: "ast_1",
        assetKind: "asset",
        createdAt: 1,
      })
      .run();
  }

  /** 模拟 agent 写路径落库：衍生行 + 本集链接（写路径带 scriptEpisodeId 时自动建链）。 */
  function writeDerivedRow(db: ReturnType<typeof makeDb>, id: string) {
    db.insert(derivedAssets)
      .values({
        id,
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "outfit",
        name: "夜行装",
        prompt: "深色紧身夜行服 · 黑色兜帽",
        usageScenario: "",
        createdAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: `sea_${id}`,
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        assetId: id,
        assetKind: "derived_asset",
        createdAt: 1,
      })
      .run();
  }

  it("入队指名 derive-assets 技能并复用活动任务，payload 指令钉住集号与声明短语", () => {
    const db = makeDb();
    makeDerivedFixture(db);
    const center = new TaskCenter(db);

    const first = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });
    const second = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });

    expect(first.task).toMatchObject({
      type: "creative_document_generation",
      state: "pending",
      maxRetries: 0,
      relatedObject: { kind: "episode_derived_assets", id: "sep_1" },
      payload: { target: "derived_assets", skill: "derive-assets", episodeId: "sep_1" },
    });
    expect(String(first.task.payload?.task)).toContain("scriptEpisodeId=sep_1");
    expect(String(first.task.payload?.task)).toContain("无需衍生资产");
    expect(second).toMatchObject({ reused: true, task: { id: first.task.id } });
  });

  it("前置缺失逐条 409：剧本为空 / 缺导演计划 / 缺本集基础资产 / 集不存在 404", () => {
    const missingEpisode = makeDb();
    try {
      enqueueCreativeDocumentGeneration(missingEpisode, new TaskCenter(missingEpisode), "prj_1", {
        target: "derived_assets",
        episodeId: "sep_missing",
      });
      throw new Error("expected episode_not_found");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "episode_not_found", status: 404 });
    }

    const emptyScript = makeDb();
    insertEpisode(emptyScript, "sep_1", 1, "");
    try {
      enqueueCreativeDocumentGeneration(emptyScript, new TaskCenter(emptyScript), "prj_1", {
        target: "derived_assets",
        episodeId: "sep_1",
      });
      throw new Error("expected episode_script_required");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "episode_script_required", status: 409 });
    }

    const noPlan = makeDb();
    insertEpisode(noPlan, "sep_1", 1, "script");
    try {
      enqueueCreativeDocumentGeneration(noPlan, new TaskCenter(noPlan), "prj_1", {
        target: "derived_assets",
        episodeId: "sep_1",
      });
      throw new Error("expected shooting_plan_required");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "shooting_plan_required", status: 409 });
    }

    const noAssets = makeDb();
    insertEpisode(noAssets, "sep_1", 1, "script");
    noAssets
      .insert(episodeProductionWorkspaces)
      .values({
        id: "epw_plan",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "plan",
        updatedAt: 1,
      })
      .run();
    try {
      enqueueCreativeDocumentGeneration(noAssets, new TaskCenter(noAssets), "prj_1", {
        target: "derived_assets",
        episodeId: "sep_1",
      });
      throw new Error("expected episode_assets_required");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "episode_assets_required", status: 409 });
    }
  });

  it("本集已有衍生资产链接时拒绝重复首次生成（content_exists）", () => {
    const db = makeDb();
    makeDerivedFixture(db);
    writeDerivedRow(db, "dst_1");

    try {
      enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
        target: "derived_assets",
        episodeId: "sep_1",
      });
      throw new Error("expected content_exists");
    } catch (error) {
      expect(error).toBeInstanceOf(CreativeDocumentTaskError);
      expect(error).toMatchObject({ code: "content_exists", status: 409 });
    }
  });

  it("写守卫只放行挂到目标集的衍生资产写入，delete/越权/漏集号一律拒绝", async () => {
    const db = makeDb();
    makeDerivedFixture(db);
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });

    await runCreativeDocumentGeneration(
      db,
      result.task,
      new AbortController().signal,
      async ({ writeGuard }) => {
        expect(
          writeGuard(
            "derived_assets",
            { scriptEpisodeId: "sep_1", baseAssetId: "ast_1" },
            "create",
          ),
        ).toBeNull();
        expect(
          writeGuard("derived_assets", { scriptEpisodeId: "sep_1", ids: ["dst_x"] }, "delete"),
        ).toBe("background_generation_write_out_of_scope");
        expect(
          writeGuard(
            "derived_assets",
            { scriptEpisodeId: "sep_2", baseAssetId: "ast_1" },
            "create",
          ),
        ).toBe("background_generation_write_out_of_scope");
        expect(writeGuard("derived_assets", { baseAssetId: "ast_1" }, "create")).toBe(
          "background_generation_write_out_of_scope",
        );
        expect(writeGuard("script_workspace", { kind: "skeleton" })).toBe(
          "background_generation_write_out_of_scope",
        );
        writeDerivedRow(db, "dst_1");
        return "已完成衍生资产写入，共 1 条";
      },
    );

    expect(db.select().from(derivedAssets).all()).toHaveLength(1);
  });

  it("0 写入但技能按契约声明「无需衍生资产」时任务合法完成", async () => {
    const db = makeDb();
    makeDerivedFixture(db);
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });

    await expect(
      runCreativeDocumentGeneration(
        db,
        result.task,
        new AbortController().signal,
        async () => "无需衍生资产",
      ),
    ).resolves.toBeUndefined();
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
  });

  it("契约：每类后台任务文案若命中 FlowGuard 规则，该规则必须以本任务技能为满足条件（防误触发注入无关技能指令）", () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "");
    makeDerivedFixture(db);
    insertEpisode(db, "sep_2", 2, "第二集剧本");
    const center = new TaskCenter(db);

    const tasks = [
      enqueueCreativeDocumentGeneration(db, center, "prj_1", { target: "skeleton" }).task,
      enqueueCreativeDocumentGeneration(db, center, "prj_1", {
        target: "shooting_plan",
        episodeId: "sep_2",
      }).task,
      enqueueCreativeDocumentGeneration(db, center, "prj_1", {
        target: "derived_assets",
        episodeId: "sep_1",
      }).task,
    ];

    for (const task of tasks) {
      const skill = String(task.payload?.skill);
      const turnText = `/${skill} ${String(task.payload?.task)}`;
      for (const rule of flowGuardRules) {
        if (!rule.when.userTextPattern || !rule.requireAnySkill) continue;
        if (!new RegExp(rule.when.userTextPattern).test(turnText)) continue;
        expect(
          rule.requireAnySkill,
          `${skill} 的任务文案命中 ${rule.id}，但该规则不接受本技能，会在后台任务中途注入无关指令`,
        ).toContain(skill);
      }
    }
  });

  it("契约：每条声明 userTextPattern 的 FlowGuard 规则必须声明非空 requireAnySkill（防误触发注入无关技能指令）", () => {
    for (const rule of flowGuardRules) {
      if (!rule.when.userTextPattern) continue;
      expect(
        Array.isArray(rule.requireAnySkill),
        `${rule.id} 声明了 userTextPattern 但 requireAnySkill 不是数组，会在用户文本命中时无技能约束地触发`,
      ).toBe(true);
      expect(
        rule.requireAnySkill?.length,
        `${rule.id} 声明了 userTextPattern 但 requireAnySkill 为空数组，会在用户文本命中时无技能约束地触发`,
      ).toBeGreaterThan(0);
    }
  });

  it("中断：AbortSignal 被传入 runSkill，runner 可读取 aborted 状态", async () => {
    const db = makeDb();
    makeDerivedFixture(db);
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });
    const controller = new AbortController();
    let seenAbortedBefore: boolean | undefined;
    let seenAbortedAfter: boolean | undefined;

    await runCreativeDocumentGeneration(db, result.task, controller.signal, async (input) => {
      seenAbortedBefore = input.signal.aborted;
      controller.abort();
      seenAbortedAfter = input.signal.aborted;
      return "无需衍生资产";
    });

    expect(seenAbortedBefore).toBe(false);
    expect(seenAbortedAfter).toBe(true);
  });

  it("partial failure：runner 中途抛错时已写入的衍生资产不会被回滚（当前行为快照，未来加事务回滚需更新此测试）", async () => {
    const db = makeDb();
    makeDerivedFixture(db);
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });

    await expect(
      runCreativeDocumentGeneration(
        db,
        result.task,
        new AbortController().signal,
        async ({ writeGuard }) => {
          expect(
            writeGuard(
              "derived_assets",
              { scriptEpisodeId: "sep_1", baseAssetId: "ast_1" },
              "create",
            ),
          ).toBeNull();
          writeDerivedRow(db, "dst_partial");
          throw new Error("runner failed mid-skill");
        },
      ),
    ).rejects.toThrow("runner failed mid-skill");

    const rows = db.select().from(derivedAssets).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("dst_partial");
  });

  it("0 写入且无声明时不得声称完成（generated_content_missing）", async () => {
    const db = makeDb();
    makeDerivedFixture(db);
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "derived_assets",
      episodeId: "sep_1",
    });

    await expect(
      runCreativeDocumentGeneration(
        db,
        result.task,
        new AbortController().signal,
        async () => "分析完成，本集建议若干衍生资产。",
      ),
    ).rejects.toMatchObject({ code: "generated_content_missing" });
  });

  it.each([
    ["skeleton", "story-skeleton", undefined],
    ["strategy", "adaptation-strategy", undefined],
    ["episode_script", "script-content", undefined],
    ["shooting_plan", "director-plan", "sep_1"],
    ["storyboard_table", "storyboard-table", "sep_1"],
    ["derived_assets", "derive-assets", "sep_1"],
  ] as const)("routes %s through workflow_skill slot", (target, skill, episodeId) => {
    const db = makeDb();
    const center = new TaskCenter(db);

    if (target !== "skeleton") insertWorkspace(db, "skeleton", "skeleton");
    if (target !== "skeleton" && target !== "strategy") {
      insertWorkspace(db, "strategy", "strategy");
    }
    if (target === "shooting_plan") insertEpisode(db, "sep_1", 1, "主角进入车站并发现目标。");
    if (target === "storyboard_table" || target === "derived_assets") makeDerivedFixture(db);

    const result = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
      target,
      ...(episodeId ? { episodeId } : {}),
    });

    expect(result.task.type).toBe("creative_document_generation");
    expect(result.task.payload).toMatchObject({ target, skill });
  });
});

describe("background creative workflow targets", () => {
  it("passes production_workspace for a shooting-plan background task", async () => {
    const db = makeDb();
    insertWorkspace(db, "skeleton", "skeleton");
    insertWorkspace(db, "strategy", "strategy");
    insertEpisode(db, "sep_1", 1, "script");
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "shooting_plan",
      episodeId: "sep_1",
    });

    let workflowTarget: { kind: string; id?: string } | undefined;
    await runCreativeDocumentGeneration(
      db,
      result.task,
      new AbortController().signal,
      async (input) => {
        workflowTarget = input.workflowTarget;
        db.insert(episodeProductionWorkspaces)
          .values({
            id: "epw_plan",
            projectId: "prj_1",
            scriptEpisodeId: "sep_1",
            kind: "shooting_plan",
            content: "generated plan",
            updatedAt: 1,
          })
          .run();
      },
    );

    expect(workflowTarget).toEqual({ kind: "production_workspace", id: "sep_1" });
  });
});

describe("分镜任务按目标集时长约束镜头数（F-080）", () => {
  function makeStoryboardFixture(db: ReturnType<typeof makeDb>, episodeDurationSec: number) {
    db.update(projects).set({ episodeDurationSec }).where(eq(projects.id, "prj_1")).run();
    insertEpisode(db, "sep_1", 1, "主角进入车站并发现目标。");
    db.insert(episodeProductionWorkspaces)
      .values({
        id: "epw_plan",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        kind: "shooting_plan",
        content: "plan",
        updatedAt: 1,
      })
      .run();
    db.insert(scriptEpisodeAssets)
      .values({
        id: "sea_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        assetId: "ast_1",
        assetKind: "asset",
        createdAt: 1,
      })
      .run();
  }

  it("30 秒集的任务文本含目标时长与最大镜头数，不碰 system prompt", () => {
    const db = makeDb();
    makeStoryboardFixture(db, 30);
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "storyboard_table",
      episodeId: "sep_1",
    });
    const text = String(result.task.payload?.task);
    expect(text).toContain("scriptEpisodeId=sep_1");
    expect(text).toContain("30 秒");
    expect(text).toContain(`最多 ${storyboardMaxShots(30)} 个镜头`);
    expect(storyboardMaxShots(30)).toBe(6);
  });

  it("导演计划任务文本含目标集时长；未设置时不加约束", () => {
    const enqueuePlan = (episodeDurationSec: number) => {
      const db = makeDb();
      db.update(projects).set({ episodeDurationSec }).where(eq(projects.id, "prj_1")).run();
      insertEpisode(db, "sep_1", 1, "主角进入车站并发现目标。");
      return String(
        enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
          target: "shooting_plan",
          episodeId: "sep_1",
        }).task.payload?.task,
      );
    };
    const withTarget = enqueuePlan(30);
    expect(withTarget).toContain("scriptEpisodeId=sep_1");
    expect(withTarget).toContain("30 秒");
    expect(enqueuePlan(0)).not.toContain("秒");
  });

  it("最大镜头数向下取整且至少为 1", () => {
    expect(storyboardMaxShots(47)).toBe(9);
    expect(storyboardMaxShots(3)).toBe(1);
    expect(storyboardMaxShots(0)).toBe(1);
  });

  it("总时长超过目标（35s > 30s）即在任务诊断里提示，不超过则不提示", async () => {
    const overrun = async (totalSec: number, shots: number) => {
      const db = makeDb();
      makeStoryboardFixture(db, 30);
      const center = new TaskCenter(db);
      const result = enqueueCreativeDocumentGeneration(db, center, "prj_1", {
        target: "storyboard_table",
        episodeId: "sep_1",
      });
      await runCreativeDocumentGeneration(
        db,
        result.task,
        new AbortController().signal,
        async () => {
          for (let i = 0; i < shots; i += 1) {
            db.insert(storyboards)
              .values({
                id: `stb_${i}`,
                projectId: "prj_1",
                scriptEpisodeId: "sep_1",
                episode: 1,
                order: i,
                durationSec: totalSec / shots,
                visualPrompt: "shot",
                createdAt: 1,
                updatedAt: 1,
              })
              .run();
          }
          db.insert(episodeProductionWorkspaces)
            .values({
              id: "epw_sb",
              projectId: "prj_1",
              scriptEpisodeId: "sep_1",
              kind: "storyboard_table",
              content: "table",
              updatedAt: 1,
            })
            .run();
        },
      );
      const payload = center.get(result.task.id)?.payload as Record<string, unknown>;
      return payload.outputDiagnostics as
        | { storyboardDurationOverrun?: Record<string, number> }
        | undefined;
    };

    const over = await overrun(60, 12);
    expect(over?.storyboardDurationOverrun).toMatchObject({
      targetSec: 30,
      totalSec: 60,
      shotCount: 12,
    });
    // 不再有容差：35 秒 > 30 秒即提示，恰好等于目标不提示。
    expect((await overrun(35, 7))?.storyboardDurationOverrun).toMatchObject({
      targetSec: 30,
      totalSec: 35,
      shotCount: 7,
    });
    expect((await overrun(30, 6))?.storyboardDurationOverrun).toBeUndefined();
  });
});
