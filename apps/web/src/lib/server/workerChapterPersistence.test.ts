/**
 * 章节生成保存与来源锁的回归：真实 worker、领域命令与 SQLite，只有模型调用使用替身。
 * 原始失败与契约见 docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
 */
import { join } from "node:path";
import type { LlmCallInput, LlmResponse } from "@markartland/agent";
import {
  chapterEvents,
  chapters,
  createDb,
  eq,
  novelMemory,
  novels,
  projects,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import type { TaskCenter, TaskRow, TaskWorker } from "@markartland/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generationStream, generationStreamKey } from "./generationStream";
import { applyTaskTerminalEffects } from "./taskTerminalEffects";
const fake = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./llm", async (original) => ({
  ...(await original<typeof import("./llm")>()),
  buildRecordingLlmClient: () => ({ call: fake.call }),
}));
import { registerWorkers } from "./workers";
const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.$client.close();
  fake.call.mockReset();
});
function setup(type: "chapter_writing" | "chapter_event_extraction") {
  const db = createDb(":memory:");
  databases.push(db);
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "u", name: "U", passwordHash: "x", createdAt: 1 }).run();
  db.insert(projects).values({ id: "p", userId: "u", name: "P", createdAt: 1, updatedAt: 1 }).run();
  db.insert(novels)
    .values({
      id: "n",
      projectId: "p",
      title: "N",
      setup: { chapterTargetWords: 20 },
      createdAt: 1,
    })
    .run();
  db.insert(chapters)
    .values({
      id: "c",
      projectId: "p",
      novelId: "n",
      index: 0,
      title: "C",
      content: "旧正文",
      writeState: "queued",
      eventState: "queued",
    })
    .run();
  db.insert(chapterEvents)
    .values({
      id: "e",
      projectId: "p",
      chapterId: "c",
      chapterTitle: "C",
      order: 0,
      coreEvent: "旧事件",
    })
    .run();
  db.insert(tasks)
    .values({
      id: "t",
      projectId: "p",
      type,
      relatedObject: { kind: "chapter", id: "c" },
      model: "fake",
      state: "running",
      payload: {},
      maxRetries: 0,
      createdAt: 1,
    })
    .run();
  const workers = new Map<string, TaskWorker>();
  const center = {
    registerWorker: (name: string, worker: TaskWorker) => workers.set(name, worker),
    createOrReuseActive: vi.fn(),
  } as unknown as TaskCenter;
  registerWorkers(db, center);
  const task = db.select().from(tasks).where(eq(tasks.id, "t")).get()!;
  const lock = () =>
    db
      .insert(tasks)
      .values({
        id: "skeleton",
        projectId: "p",
        type: "creative_document_generation",
        state: "pending",
        relatedObject: { kind: "script_workspace", id: "p:skeleton" },
        payload: { target: "skeleton" },
        createdAt: 2,
      })
      .run();
  const eventJson = JSON.stringify([
    {
      characters: [],
      coreEvent: "新事件",
      mainPlotRelevance: 5,
      informationDensity: 5,
      estimatedDurationSec: 10,
      emotionalIntensity: 5,
      adaptationValue: 5,
    },
  ]);
  fake.call.mockImplementation(
    async (input: LlmCallInput): Promise<LlmResponse> => ({
      text:
        type === "chapter_event_extraction"
          ? eventJson
          : input.purpose === "structured_generation"
            ? JSON.stringify({ summary: "新摘要" })
            : "新".repeat(20),
      toolCalls: [],
      finishReason: "stop",
      usage: { promptTokens: 1, completionTokens: 1 },
    }),
  );
  const controller = new AbortController();
  const run = () => workers.get(type)!(task, controller.signal, { releaseSchedulingSlot() {} });
  return {
    db,
    task,
    lock,
    run,
    center,
    controller,
    key:
      type === "chapter_writing"
        ? generationStreamKey.chapter("c")
        : generationStreamKey.events("c"),
  };
}

describe("regression: 章节保存失败不能冒充完成（2026-10-16）", () => {
  it.each(["chapter_writing", "chapter_event_extraction"] as const)(
    "正常 %s 保存结果并完成流",
    async (type) => {
      const { db, run, key } = setup(type);
      await run();
      expect(generationStream.get("p", key)?.status).toBe("done");
      const chapter = db.select().from(chapters).get()!;
      if (type === "chapter_writing") {
        expect(chapter.content).toBe("新".repeat(20));
        expect(db.select().from(novelMemory).get()?.lastChapterIndex).toBe(0);
      } else expect(db.select().from(chapterEvents).get()?.coreEvent).toBe("新事件");
    },
  );
  it.each(["chapter_writing", "chapter_event_extraction"] as const)(
    "regression: %s 模型返回时来源被锁，拒绝保存且结束为错误（2026-10-16）",
    async (type) => {
      const { db, run, lock, key } = setup(type);
      const original = fake.call.getMockImplementation()!;
      let first = true;
      fake.call.mockImplementation(async (input) => {
        if (first) {
          first = false;
          lock();
        }
        return original(input);
      });
      await expect(run()).rejects.toThrow("skeleton_source_locked");
      expect(db.select().from(chapters).get()?.content).toBe("旧正文");
      expect(db.select().from(chapterEvents).get()?.coreEvent).toBe("旧事件");
      expect(db.select().from(novelMemory).all()).toHaveLength(0);
      expect(generationStream.get("p", key)?.status).toBe("error");
      expect(
        db.select().from(chapters).get()?.[
          type === "chapter_writing" ? "writeState" : "eventState"
        ],
      ).toBe("failed");
    },
  );
  it("regression: 记忆保存失败时正文也回滚，保留旧章节（2026-10-16）", async () => {
    const { db, run, key } = setup("chapter_writing");
    db.$client.exec(
      "CREATE TEMP TRIGGER reject_memory BEFORE INSERT ON novel_memory BEGIN SELECT RAISE(ABORT, 'memory_unavailable'); END",
    );
    await expect(run()).rejects.toThrow("memory_unavailable");
    expect(db.select().from(chapters).get()?.content).toBe("旧正文");
    expect(db.select().from(novelMemory).all()).toHaveLength(0);
    expect(generationStream.get("p", key)?.status).toBe("error");
  });
  it("regression: 章节写入失败不能提前推进运行记忆（2026-10-16）", async () => {
    const { db, run } = setup("chapter_writing");
    db.$client.exec(
      "CREATE TEMP TRIGGER reject_content BEFORE UPDATE OF content ON chapters BEGIN SELECT RAISE(ABORT, 'content_unavailable'); END",
    );
    await expect(run()).rejects.toThrow("content_unavailable");
    expect(db.select().from(novelMemory).all()).toHaveLength(0);
    expect(db.select().from(chapters).get()?.content).toBe("旧正文");
  });
  it.each(["chapter_writing", "chapter_event_extraction"] as const)(
    "regression: %s 运行前被来源锁拒绝仍收口章节状态（2026-10-16）",
    async (type) => {
      const { db, task, lock, run } = setup(type);
      lock();
      await expect(run()).rejects.toThrow("skeleton_source_locked");
      expect(fake.call).not.toHaveBeenCalled();
      applyTaskTerminalEffects(db, {
        ...task,
        state: "failed",
        failureReason: "skeleton_source_locked",
      });
      expect(
        db.select().from(chapters).get()?.[
          type === "chapter_writing" ? "writeState" : "eventState"
        ],
      ).toBe("failed");
    },
  );
  it.each(["chapter_writing", "chapter_event_extraction"] as const)(
    "regression: %s 锁定期间取消可收口，迟到终态不覆盖已成功章节（2026-10-16）",
    (type) => {
      const { db, task, lock } = setup(type);
      lock();
      const field = type === "chapter_writing" ? "writeState" : "eventState";
      applyTaskTerminalEffects(db, { ...task, state: "cancelled" });
      expect(db.select().from(chapters).get()?.[field]).toBe("failed");
      db.update(chapters)
        .set({ [field]: "succeeded" })
        .run();
      applyTaskTerminalEffects(db, { ...task, state: "failed", failureReason: "late" });
      expect(db.select().from(chapters).get()?.[field]).toBe("succeeded");
    },
  );
});

/** 保存后的链式入队与迟到异常仍须遵守相同终态保护。 */
describe("regression: 章节迟到失败不覆盖已保存结果（2026-10-16）", () => {
  it("regression: 续章入队失败保留本章已成功正文与记忆（2026-10-16）", async () => {
    const { db, task, run, center } = setup("chapter_writing");
    task.payload.chain = true;
    db.insert(chapters)
      .values({
        id: "next",
        projectId: "p",
        novelId: "n",
        index: 1,
        title: "Next",
        content: "",
        writeState: "idle",
      })
      .run();
    vi.mocked(center.createOrReuseActive).mockImplementation(() => {
      throw new Error("queue_unavailable");
    });
    await expect(run()).rejects.toThrow("queue_unavailable");
    expect(db.select().from(chapters).where(eq(chapters.id, "c")).get()).toMatchObject({
      content: "新".repeat(20),
      writeState: "succeeded",
    });
    expect(db.select().from(novelMemory).get()?.lastChapterIndex).toBe(0);
  });
  it.each(["chapter_writing", "chapter_event_extraction"] as const)(
    "regression: %s 旧worker失败不覆盖新任务状态（2026-10-16）",
    async (type) => {
      const { db, run, key } = setup(type);
      const field = type === "chapter_writing" ? "writeState" : "eventState";
      fake.call.mockImplementationOnce(async () => {
        db.insert(tasks)
          .values({
            id: "new-task",
            projectId: "p",
            type,
            relatedObject: { kind: "chapter", id: "c" },
            state: "running",
            payload: {},
            createdAt: 9,
          })
          .run();
        db.update(chapters)
          .set({ [field]: "generating" })
          .run();
        generationStream.begin("p", key);
        throw new Error("late_failure");
      });
      await expect(run()).rejects.toThrow("late_failure");
      expect(db.select().from(chapters).get()?.[field]).toBe("generating");
      expect(generationStream.get("p", key)?.status).toBe("generating");
    },
  );
});

it.each(["chapter_writing", "chapter_event_extraction"] as const)(
  "regression: %s 取消后的迟到正常响应不保存（2026-10-16）",
  async (type) => {
    const { db, task, controller, run, key } = setup(type);
    const original = fake.call.getMockImplementation()!;
    fake.call.mockImplementationOnce(async (input) => {
      controller.abort();
      db.update(tasks).set({ state: "cancelled" }).where(eq(tasks.id, task.id)).run();
      applyTaskTerminalEffects(db, { ...task, state: "cancelled" });
      return original(input);
    });
    await expect(run()).rejects.toThrow();
    expect(db.select().from(chapters).get()?.content).toBe("旧正文");
    expect(db.select().from(chapterEvents).get()?.coreEvent).toBe("旧事件");
    expect(db.select().from(novelMemory).all()).toHaveLength(0);
    expect(generationStream.get("p", key)?.status).not.toBe("done");
  },
);
