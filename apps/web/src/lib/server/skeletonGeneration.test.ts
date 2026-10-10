import { join } from "node:path";
import { LlmExecutionError } from "@markartland/agent";
import {
  chapterEvents,
  chapters,
  createDb,
  novels,
  projects,
  runMigrations,
  scriptWorkspaces,
  users,
} from "@markartland/db";
import { TaskCenter } from "@markartland/tasks";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  enqueueCreativeDocumentGeneration,
  runCreativeDocumentGeneration,
} from "./creativeDocumentTasks";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users).values({ id: "u", name: "U", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({ id: "p", userId: "u", name: "P", episodeCount: 6, createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(novels).values({ id: "n", projectId: "p", title: "N", createdAt: 1 }).run();
  for (const index of [0, 1]) {
    db.insert(chapters)
      .values({
        id: `c${index}`,
        projectId: "p",
        novelId: "n",
        index,
        title: `Chapter ${index}`,
        content: `完整原文${index}😀\n不删伏笔`,
        wordCount: 20,
      })
      .run();
    db.insert(chapterEvents)
      .values({
        id: `e${index}`,
        projectId: "p",
        chapterId: `c${index}`,
        chapterTitle: `Chapter ${index}`,
        order: 0,
        coreEvent: `事件${index}`,
        notes: `全部细节${index}`,
        sourceQuote: `原文引用${index}`,
      })
      .run();
  }
  const center = new TaskCenter(db);
  return {
    db,
    center,
    task: enqueueCreativeDocumentGeneration(db, center, "p", { target: "skeleton" }).task,
  };
}

type StageInput = Parameters<Parameters<typeof runCreativeDocumentGeneration>[3]>[0] & {
  generationStage: { kind: string; key: string; source?: string; episodes?: number[] };
  stateOverride: {
    read: (kind: string, query?: Record<string, unknown>) => Promise<unknown>;
    write: (kind: string, data: Record<string, unknown>, action?: string) => Promise<unknown>;
  };
};

function scripted(calls: string[], failAt?: string) {
  return async (base: Parameters<Parameters<typeof runCreativeDocumentGeneration>[3]>[0]) => {
    const input = base as StageInput;
    expect(input.generationStage).toBeDefined();
    const stage = input.generationStage;
    calls.push(stage.key);
    // 2026-10-10 起普通失败在段级自动重试；测试用预算耗尽表达「本次运行终止」。
    if (stage.key === failAt) throw new LlmExecutionError("budget_exhausted", "model timeout");
    const data: Record<string, unknown> = {
      kind: "skeleton",
      content: `详细生成段落:${stage.key}`,
    };
    if (stage.kind === "plan")
      data.structured = {
        episodeSources: Array.from({ length: 6 }, (_, i) => ({
          episode: i + 1,
          chapterIds: [i < 3 ? "c0" : "c1"],
        })),
      };
    if (stage.kind === "episodes")
      data.structured = {
        episodes: stage.episodes?.map((episode) => ({
          episode,
          content: `### 集${episode}\n完整剧情与集末钩子`,
        })),
      };
    expect(input.writeGuard("script_workspace", data, "upsert")).toBeNull();
    const result = await input.stateOverride.write("script_workspace", data, "upsert");
    expect(result).toMatchObject({ ok: true });
  };
}

// 对应 docs/fixlog/2026-10-07-story-skeleton-resume.md；真实任务/SQLite/版本命令，只有模型调用替代。
describe("regression: 骨架一口气生成超时后无法续接（2026-10-07）", () => {
  it("每段保存，中断后新任务跳过已完成段且最终完整覆盖集数", async () => {
    const { db, center, task } = fixture();
    const calls: string[] = [];
    await expect(
      runCreativeDocumentGeneration(
        db,
        task,
        new AbortController().signal,
        scripted(calls, "source:1"),
      ),
    ).rejects.toThrow("model timeout");
    const partial = db.select().from(scriptWorkspaces).get();
    expect(partial?.content).toContain("source:0");
    expect(partial?.structured.skeletonGeneration).toMatchObject({
      completed: false,
      steps: [{ key: "source:0" }],
    });
    center.cancel(task.id);
    const resumed = enqueueCreativeDocumentGeneration(db, new TaskCenter(db), "p", {
      target: "skeleton",
    }).task;
    const nextCalls: string[] = [];
    await runCreativeDocumentGeneration(
      db,
      resumed,
      new AbortController().signal,
      scripted(nextCalls),
    );
    expect(nextCalls).not.toContain("source:0");
    const complete = db.select().from(scriptWorkspaces).get();
    expect(complete?.structured.skeletonGeneration).toMatchObject({ completed: true });
    for (let n = 1; n <= 6; n++)
      expect(complete?.content.match(new RegExp(`### 集${n}\\b`, "g"))).toHaveLength(1);
    expect(() =>
      enqueueCreativeDocumentGeneration(db, center, "p", { target: "skeleton" }),
    ).toThrow("content_exists");
    db.$client.close();
  });

  it("传入完整原文、事件和引用，来源改变后保留已完成片段并暂停", async () => {
    const { db, task } = fixture();
    const sources: string[] = [];
    const run = scripted([]);
    await expect(
      runCreativeDocumentGeneration(db, task, new AbortController().signal, async (base) => {
        const input = base as StageInput;
        if (input.generationStage.kind === "source")
          sources.push(input.generationStage.source ?? "");
        await run(base);
        if (input.generationStage.key === "source:0")
          db.update(chapters).set({ content: "人工修改原文" }).where(eq(chapters.id, "c1")).run();
      }),
    ).rejects.toThrow("skeleton_source_changed");
    expect(sources.join("")).toContain("完整原文0😀");
    expect(sources.join("")).toContain("全部细节0");
    expect(sources.join("")).toContain("原文引用0");
    expect(db.select().from(scriptWorkspaces).get()?.content).toContain("source:0");
    db.$client.close();
  });

  it("取消后不保存下一段，半成品不得启动改编策略", async () => {
    const { db, center, task } = fixture();
    const controller = new AbortController();
    const calls: string[] = [];
    const run = scripted(calls);
    await expect(
      runCreativeDocumentGeneration(db, task, controller.signal, async (input) => {
        await run(input);
        controller.abort();
      }),
    ).rejects.toThrow();
    expect(calls).toEqual(["source:0"]);
    expect(() =>
      enqueueCreativeDocumentGeneration(db, center, "p", { target: "strategy" }),
    ).toThrow("story_skeleton_required");
    db.$client.close();
  });

  it("长章按 Unicode 码点无损切片，所有字段和末尾伏笔仍传入", async () => {
    const { db, task } = fixture();
    const original = `${"😀剧情细节".repeat(6000)}末尾伏笔`;
    db.update(chapters).set({ content: original }).where(eq(chapters.id, "c0")).run();
    const sources: string[] = [];
    const run = scripted([]);
    await expect(
      runCreativeDocumentGeneration(db, task, new AbortController().signal, async (base) => {
        const input = base as StageInput;
        if (input.generationStage.kind !== "source")
          throw new LlmExecutionError("budget_exhausted", "sources saved");
        const source = input.generationStage.source ?? "";
        expect(Array.from(source).length).toBeLessThanOrEqual(16000);
        sources.push(source);
        await run(base);
      }),
    ).rejects.toThrow("sources saved");
    const chapter = db.select().from(chapters).where(eq(chapters.id, "c0")).get();
    const events = db.select().from(chapterEvents).where(eq(chapterEvents.chapterId, "c0")).all();
    expect(sources.join("")).toContain(JSON.stringify({ ...chapter, events }));
    expect(sources.length).toBeGreaterThan(2);
    db.$client.close();
  });

  it("原文未变化但骨架被人工编辑时停止续写，保留人工内容", async () => {
    const { db, task } = fixture();
    const run = scripted([]);
    await expect(
      runCreativeDocumentGeneration(db, task, new AbortController().signal, async (input) => {
        await run(input);
        db.update(scriptWorkspaces).set({ content: "人工保留内容", version: 9 }).run();
      }),
    ).rejects.toThrow("skeleton_content_changed");
    expect(db.select().from(scriptWorkspaces).get()?.content).toBe("人工保留内容");
    await expect(
      runCreativeDocumentGeneration(db, task, new AbortController().signal, scripted([])),
    ).rejects.toThrow("skeleton_content_changed");
    db.$client.close();
  });

  it("缺集或引用不存在的章节不能保存规划检查点", async () => {
    const { db, task } = fixture();
    let planAttempts = 0;
    const run = scripted([]);
    await expect(
      runCreativeDocumentGeneration(
        db,
        task,
        new AbortController().signal,
        async (base) => {
          const input = base as StageInput;
          if (input.generationStage.kind !== "plan") return run(base);
          expect(
            await input.stateOverride.write(
              "script_workspace",
              {
                kind: "skeleton",
                content: "invalid plan",
                structured: { episodeSources: [{ episode: 1, chapterIds: ["foreign"] }] },
              },
              "upsert",
            ),
          ).toMatchObject({ error: "skeleton_episode_sources_invalid" });
          // 段级会自动重试：第二次尝试用预算耗尽终止本次运行。
          if (planAttempts++ > 0)
            throw new LlmExecutionError("budget_exhausted", "plan kept failing");
        },
        { pause: async () => {} },
      ),
    ).rejects.toThrow("plan kept failing");
    expect(db.select().from(scriptWorkspaces).get()?.structured.skeletonGeneration).toMatchObject({
      completed: false,
      steps: [{ key: "source:0" }, { key: "source:1" }],
    });
    db.$client.close();
  });

  it("取消发生在工具写入前时没有副作用，晚到回调也不能写入", async () => {
    const { db, task } = fixture();
    const controller = new AbortController();
    let late: StageInput["stateOverride"]["write"] | undefined;
    await expect(
      runCreativeDocumentGeneration(db, task, controller.signal, async (base) => {
        const input = base as StageInput;
        late = input.stateOverride.write;
        controller.abort();
        await input.stateOverride.write(
          "script_workspace",
          { kind: "skeleton", content: "must not save" },
          "upsert",
        );
      }),
    ).rejects.toThrow();
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(0);
    expect(
      await late?.("script_workspace", { kind: "skeleton", content: "late output" }, "upsert"),
    ).toMatchObject({ error: "skeleton_stage_already_closed" });
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(0);
    db.$client.close();
  });
});

describe("regression: 单段失败自动重试直到成功（2026-10-10-生成任务不停止与来源锁定）", () => {
  it("非停止错误按指数退避重跑同一段，成功后继续后续段", async () => {
    const { db, task } = fixture();
    const delays: number[] = [];
    const calls: string[] = [];
    let source1Attempts = 0;
    const run = scripted(calls);
    await runCreativeDocumentGeneration(
      db,
      task,
      new AbortController().signal,
      async (base) => {
        const input = base as StageInput;
        // 用户裁决：除取消/预算/来源变更外，单段失败重跑同一段直到成功。
        if (input.generationStage.key === "source:1") {
          source1Attempts += 1;
          if (source1Attempts <= 2) throw new LlmExecutionError("stalled", "fixture stall");
        }
        await run(base);
      },
      {
        pause: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(source1Attempts).toBe(3);
    expect(delays).toEqual([5_000, 10_000]);
    const workspace = db.select().from(scriptWorkspaces).get();
    expect(workspace?.structured.skeletonGeneration).toMatchObject({ completed: true });
    db.$client.close();
  });

  it("预算耗尽不重试，本次运行按用户裁决允许停止", async () => {
    const { db, task } = fixture();
    const calls: string[] = [];
    await expect(
      runCreativeDocumentGeneration(
        db,
        task,
        new AbortController().signal,
        async (base) => {
          calls.push((base as StageInput).generationStage.key);
          throw new LlmExecutionError("budget_exhausted", "fixture budget");
        },
        { pause: async () => {} },
      ),
    ).rejects.toThrow("fixture budget");
    expect(calls).toEqual(["source:0"]);
    db.$client.close();
  });
});
