import { join } from "node:path";
import {
  chapterEvents,
  chapters,
  createDb,
  novels,
  projects,
  runMigrations,
  scriptWorkspaces,
  tasks,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { saveScriptWorkspace } from "./dataObjects/documentCommands";
import {
  appendChapters,
  createNovel,
  deleteChapters,
  replaceChapterEvents,
  updateChapter,
  updateNovel,
} from "./dataObjects/narrativeCommands";
import { updateProject } from "./dataObjects/projectCommands";
import { skeletonSourceLockError } from "./skeletonSourceLock";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "u", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({
      id: "p",
      userId: "u",
      name: "P",
      episodeCount: 6,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(novels).values({ id: "n", projectId: "p", title: "N", createdAt: 1 }).run();
  db.insert(chapters)
    .values({
      id: "c0",
      projectId: "p",
      novelId: "n",
      index: 0,
      title: "C0",
      content: "原文",
      wordCount: 2,
    })
    .run();
  db.insert(chapterEvents)
    .values({
      id: "e0",
      projectId: "p",
      chapterId: "c0",
      chapterTitle: "C0",
      order: 0,
      coreEvent: "事件",
    })
    .run();
  return db;
}

function userContext(projectId = "p") {
  return {
    projectId,
    actor: "user" as const,
    source: "api" as const,
    operationId: "op-lock",
  };
}

/** 直接插一条任务行，模拟任务中心里的活动骨架生成。 */
function insertTask(db: ReturnType<typeof fixture>, state: "pending" | "running" | "failed") {
  db.insert(tasks)
    .values({
      id: `t-${state}`,
      projectId: "p",
      type: "creative_document_generation",
      state,
      relatedObject: { kind: "script_workspace", id: "p:skeleton" },
      payload: { target: "skeleton", skill: "story-skeleton" },
      maxRetries: 0,
      retryCount: 0,
      createdAt: 1,
    })
    .run();
}

describe("骨架生成期间的来源锁（2026-10-10-生成任务不停止与来源锁定 D-004）", () => {
  it("存在活动骨架任务时判定为锁定，结束或非骨架任务不锁", () => {
    const db = fixture();
    expect(skeletonSourceLockError(db, "p")).toBeNull();
    insertTask(db, "running");
    expect(skeletonSourceLockError(db, "p")).toBe("skeleton_source_locked");
    db.update(tasks).set({ state: "failed" }).where(eq(tasks.id, "t-running")).run();
    expect(skeletonSourceLockError(db, "p")).toBeNull();
    insertTask(db, "pending");
    expect(skeletonSourceLockError(db, "p")).toBe("skeleton_source_locked");
    db.$client.close();
  });

  it("锁定时章节、小说与事件写入命令返回 skeleton_source_locked", () => {
    const db = fixture();
    insertTask(db, "running");
    const context = userContext();
    expect(updateChapter(db, context, "c0", { content: "改" })).toMatchObject({
      ok: false,
      code: "skeleton_source_locked",
    });
    expect(
      appendChapters(db, context, "n", [{ novelId: "n", index: 1, title: "C1" }]),
    ).toMatchObject({ ok: false, code: "skeleton_source_locked" });
    expect(deleteChapters(db, context, ["c0"])).toMatchObject({
      ok: false,
      code: "skeleton_source_locked",
    });
    expect(updateNovel(db, context, "n", { title: "改" })).toMatchObject({
      ok: false,
      code: "skeleton_source_locked",
    });
    expect(
      replaceChapterEvents(db, context, { chapterId: "c0" }, [
        { coreEvent: "新事件", characters: [] },
      ]),
    ).toMatchObject({ ok: false, code: "skeleton_source_locked" });
    db.$client.close();
  });

  it("锁定不影响新建小说以外的读取；解锁后同一命令成功", () => {
    const db = fixture();
    const context = userContext();
    expect(updateChapter(db, context, "c0", { content: "改" })).toMatchObject({ ok: true });
    insertTask(db, "running");
    expect(updateChapter(db, context, "c0", { content: "再改" })).toMatchObject({ ok: false });
    db.update(tasks).set({ state: "succeeded" }).where(eq(tasks.id, "t-running")).run();
    expect(updateChapter(db, context, "c0", { content: "解锁后改" })).toMatchObject({ ok: true });
    db.$client.close();
  });

  it("锁定时项目更新被拒绝，解锁后成功", () => {
    const db = fixture();
    insertTask(db, "running");
    expect(updateProject(db, userContext(), "u", "p", { name: "改名" })).toMatchObject({
      ok: false,
      code: "skeleton_source_locked",
    });
    db.update(tasks).set({ state: "cancelled" }).where(eq(tasks.id, "t-running")).run();
    expect(updateProject(db, userContext(), "u", "p", { name: "改名" })).toMatchObject({
      ok: true,
    });
    db.$client.close();
  });

  it("锁定时用户与 agent 不能保存骨架工作区，worker 写入不受限", () => {
    const db = fixture();
    db.insert(scriptWorkspaces)
      .values({
        id: "sws",
        projectId: "p",
        kind: "skeleton",
        content: "v0",
        version: 0,
        updatedAt: 1,
      })
      .run();
    insertTask(db, "running");
    expect(
      saveScriptWorkspace(db, userContext(), { kind: "skeleton", content: "用户改" }),
    ).toMatchObject({ ok: false, code: "skeleton_source_locked" });
    expect(
      saveScriptWorkspace(
        db,
        {
          projectId: "p",
          actor: "worker",
          source: "task",
          operationId: "op-worker",
          expectedVersion: 0,
        },
        { kind: "skeleton", content: "worker 改" },
      ),
    ).toMatchObject({ ok: true });
    db.$client.close();
  });

  it("createNovel 等来源写入在锁定时同样被拒绝", () => {
    const db = fixture();
    insertTask(db, "running");
    expect(createNovel(db, userContext(), { title: "新小说" })).toMatchObject({
      ok: false,
      code: "skeleton_source_locked",
    });
    db.$client.close();
  });
});
