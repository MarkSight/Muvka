import type { LlmCallInput, LlmClient, LlmResponse } from "@markartland/agent";
import {
  type MarkArtLandDb,
  chapters,
  createDb,
  eq,
  novels,
  projects,
  runMigrations,
  storyBible,
  tasks,
  users,
} from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGenerationStreamRegistry } from "./generationStream";
import { runChapterOutlineGeneration } from "./workers";

function response(text: string): LlmResponse {
  return {
    text,
    toolCalls: [],
    usage: { promptTokens: 1, completionTokens: 1 },
    finishReason: "stop",
  };
}

const validOutline = JSON.stringify([
  { title: "开端", outline: "主角出场。" },
  { title: "转折", outline: "冲突升级。" },
]);

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, `${process.cwd()}/../../packages/db/drizzle`);
  db.insert(users)
    .values({ id: "user-1", name: "Fixture", passwordHash: "hash", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "project-1",
      userId: "user-1",
      name: "Outline",
      projectType: "comic_drama",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(novels)
    .values({ id: "novel-1", projectId: "project-1", title: "站台尽头", createdAt: 1 })
    .run();
  db.insert(storyBible)
    .values({
      id: "bible-1",
      projectId: "project-1",
      novelId: "novel-1",
      structured: { logline: "x" },
      content: "x",
      updatedAt: 1,
    })
    .run();
  return db;
}

function insertTask(db: MarkArtLandDb) {
  db.insert(tasks)
    .values({
      id: "task-outline",
      projectId: "project-1",
      type: "chapter_outline_generation",
      state: "running",
      model: "fake-model",
      payload: {},
      relatedObject: { kind: "novel", id: "novel-1" },
      createdAt: 1,
    })
    .run();
  return db.select().from(tasks).where(eq(tasks.id, "task-outline")).get()!;
}

describe("chapter outline worker", () => {
  let db: MarkArtLandDb;

  beforeEach(() => {
    db = makeDb();
  });

  it("regenerates once before writing when the first reply and its repair are unparseable", async () => {
    const replies = ["", "", validOutline];
    const call = vi.fn(async (_input: LlmCallInput) => response(replies.shift() ?? ""));
    const llm: LlmClient = { call };

    await runChapterOutlineGeneration(db, insertTask(db), undefined, {
      llm,
      streamRegistry: createGenerationStreamRegistry({ retainMs: 60_000 }),
    });

    // 主生成 + 修复 + 重新主生成
    expect(call).toHaveBeenCalledTimes(3);
    expect(call.mock.calls[2]![0].purpose).toBe("structured_generation");
    const rows = db.select().from(chapters).where(eq(chapters.novelId, "novel-1")).all();
    expect(rows.map((row) => row.title).sort()).toEqual(["开端", "转折"]);
  });

  it("fails with a model excerpt and writes nothing when both generations are unparseable", async () => {
    const garbage = `抱歉我无法完成。${"x".repeat(400)}`;
    const call = vi.fn(async (_input: LlmCallInput) => response(garbage));
    const llm: LlmClient = { call };

    const error = await runChapterOutlineGeneration(db, insertTask(db), undefined, {
      llm,
      streamRegistry: createGenerationStreamRegistry({ retainMs: 60_000 }),
    }).then(
      () => null,
      (err: unknown) => err as Error,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error!.message).toContain("抱歉我无法完成。");
    expect(error!.message).not.toContain("x".repeat(250));
    expect(call).toHaveBeenCalledTimes(4);
    expect(db.select().from(chapters).where(eq(chapters.novelId, "novel-1")).all()).toHaveLength(0);
  });
});
