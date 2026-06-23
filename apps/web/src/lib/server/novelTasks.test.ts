import { join } from "node:path";
import {
  createDb,
  modelBindings,
  novels,
  projects,
  runMigrations,
  storyBible,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  enqueueChapterOutlineGeneration,
  enqueueChapterWriting,
  enqueueStoryBibleGeneration,
} from "./novelTasks";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("enqueueStoryBibleGeneration", () => {
  it("creates a queued bible placeholder and records the text model on the task", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();
    const novel = {
      id: "nvl_1",
      projectId: "prj_1",
      title: "Cyber Duck Shop 2077",
      author: "",
      sourcePath: null,
      mode: "authored",
      idea: "A roast duck shop in a cyber city",
      styleId: "",
      setup: {},
      status: "draft",
      createdAt: 1,
    };
    db.insert(novels).values(novel).run();
    const taskCenter = new TaskCenter(db);

    const task = enqueueStoryBibleGeneration(db, taskCenter, "prj_1", novel);

    expect(task.model).toBe("deepseek::deepseek-chat");
    expect(task.description).toBe("Generate story bible: Cyber Duck Shop 2077");
    expect(
      db.select().from(storyBible).where(eq(storyBible.projectId, "prj_1")).get(),
    ).toMatchObject({
      novelId: "nvl_1",
      state: "queued",
      errorReason: null,
    });
  });

  it("regression: 故事圣经重新生成排队时保留旧错误直到成功（2026-06-23）", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const novel = {
      id: "nvl_1",
      projectId: "prj_1",
      title: "Novel",
      author: "",
      sourcePath: null,
      mode: "authored",
      idea: "Idea",
      styleId: "",
      setup: {},
      status: "draft",
      createdAt: 1,
    };
    db.insert(novels).values(novel).run();
    db.insert(storyBible)
      .values({
        id: "bib_1",
        projectId: "prj_1",
        novelId: "nvl_1",
        structured: {},
        content: "",
        state: "failed",
        errorReason: "旧错误",
        version: 1,
        updatedAt: 1,
      })
      .run();

    enqueueStoryBibleGeneration(db, new TaskCenter(db), "prj_1", novel);

    expect(
      db.select().from(storyBible).where(eq(storyBible.projectId, "prj_1")).get(),
    ).toMatchObject({ state: "queued", errorReason: "旧错误" });
  });
});

describe("novel text task enqueuing", () => {
  it("records the text model on chapter outline and writing tasks", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(modelBindings)
      .values({
        id: "bnd_1",
        projectId: null,
        kind: "text",
        slot: "default",
        providerId: "deepseek",
        modelName: "deepseek-chat",
      })
      .run();
    const taskCenter = new TaskCenter(db);

    const outlineTask = enqueueChapterOutlineGeneration(db, taskCenter, "prj_1", {
      id: "nvl_1",
      title: "Cyber Duck Shop 2077",
      append: false,
    });
    const writingTask = enqueueChapterWriting(db, taskCenter, "prj_1", {
      id: "chp_1",
      title: "Neon Oven",
      index: 0,
      chain: true,
    });

    expect(outlineTask.model).toBe("deepseek::deepseek-chat");
    expect(writingTask.model).toBe("deepseek::deepseek-chat");
  });

  it("does not retry chapter outline tasks at the scheduler layer", () => {
    const db = makeDb();
    db.insert(users)
      .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
      .run();
    db.insert(projects)
      .values({
        id: "prj_1",
        userId: "usr_1",
        name: "Novel",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const taskCenter = new TaskCenter(db);

    const task = enqueueChapterOutlineGeneration(db, taskCenter, "prj_1", {
      id: "novel_1",
      title: "Novel",
      append: false,
      count: 12,
    });

    expect(task.maxRetries).toBe(0);
  });
});
