import { join } from "node:path";
import {
  chapterEvents,
  chapters,
  createDb,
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
import {
  CreativeDocumentTaskError,
  enqueueCreativeDocumentGeneration,
  runCreativeDocumentGeneration,
} from "./creativeDocumentTasks";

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

describe("creative document task contract", () => {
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
    insertWorkspace(db, "skeleton", "");
    const result = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "prj_1", {
      target: "skeleton",
    });

    await runCreativeDocumentGeneration(
      db,
      result.task,
      new AbortController().signal,
      async ({ writeGuard }) => {
        expect(writeGuard("script_workspace", { kind: "strategy" })).toBe(
          "background_generation_write_out_of_scope",
        );
        expect(writeGuard("script_workspace", { kind: "skeleton" })).toBeNull();
        db.update(scriptWorkspaces)
          .set({ content: "generated skeleton" })
          .where(eq(scriptWorkspaces.id, "sws_skeleton"))
          .run();
      },
    );

    expect(db.select().from(scriptWorkspaces).get()?.content).toBe("generated skeleton");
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
