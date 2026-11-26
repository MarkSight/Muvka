/**
 * Agent 状态读的分页契约：`read_project_state` 对可增长列表（章、章节事件）返回有界页，
 * 未显式分页时自动截断并给出 `nextOffset`；事件读不再携带整章正文。
 *
 * 走真实 `stateAccess`（`agent.ts` 的读分支）+ 真实 SQLite：分页必须发生在 SQL 里，
 * 纯函数测试覆盖不到「整表读出来再切」这类实现偏差。
 * 对应 docs/fixlog/2026-10-11-model-input-capacity-guard.md。
 */
import { join } from "node:path";
import {
  chapterEvents,
  chapters,
  createDb,
  novels,
  projects,
  runMigrations,
  scriptWorkspaces,
  users,
} from "@muvka/db";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_STATE_PAGE_ITEMS, MAX_SKELETON_STEP_PAGE_CHARS } from "./projectStateContract";

const state = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock("./context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context")>();
  return { ...actual, serverContext: () => ({ db: state.db, taskCenter: {} }) };
});

const { stateAccess } = await import("./agent");

const chapterCount = 3;
const eventsPerChapter = 90;

function seed() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "Mark", passwordHash: "hash", locale: "zh", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Novel", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(novels)
    .values({
      id: "nvl_1",
      projectId: "prj_1",
      title: "Novel",
      author: "",
      sourcePath: null,
      mode: "authored",
      idea: "idea",
      styleId: "",
      setup: {},
      status: "outlined",
      createdAt: 1,
    })
    .run();
  for (let index = 0; index < chapterCount; index += 1) {
    db.insert(chapters)
      .values({
        id: `chp_${index}`,
        novelId: "nvl_1",
        projectId: "prj_1",
        index,
        title: `Chapter ${index + 1}`,
        content: `整章正文 ${index}`.repeat(200),
        outline: "",
        wordCount: 10,
        writeState: "succeeded",
      })
      .run();
    for (let order = 0; order < eventsPerChapter; order += 1) {
      db.insert(chapterEvents)
        .values({
          id: `evt_${index}_${order}`,
          projectId: "prj_1",
          chapterId: `chp_${index}`,
          order,
          chapterTitle: `Chapter ${index + 1}`,
          characters: ["A"],
          coreEvent: `事件 ${index}-${order}`,
          sourceQuote: `引文 ${order}`,
        })
        .run();
    }
  }
  // 另一个项目的数据不得混进本项目的页里（章序号在同一 novelId 下唯一，所以另建一份小说行）。
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(novels)
    .values({
      id: "nvl_2",
      projectId: "prj_2",
      title: "Other",
      author: "",
      sourcePath: null,
      mode: "authored",
      idea: "idea",
      styleId: "",
      setup: {},
      status: "outlined",
      createdAt: 1,
    })
    .run();
  db.insert(chapters)
    .values({
      id: "chp_other",
      novelId: "nvl_2",
      projectId: "prj_2",
      index: 0,
      title: "Other",
      content: "other",
      outline: "",
      wordCount: 1,
      writeState: "succeeded",
    })
    .run();
  db.insert(chapterEvents)
    .values({
      id: "evt_other",
      projectId: "prj_2",
      chapterId: "chp_other",
      order: 0,
      chapterTitle: "Other",
      characters: [],
      coreEvent: "别项目的事件",
    })
    .run();
  // 分段生成的骨架：检查点里存着每段完整正文，正是把上下文撑爆的那部分。
  db.insert(scriptWorkspaces)
    .values({
      id: "sws_skeleton",
      projectId: "prj_1",
      kind: "skeleton",
      content: "骨架正文",
      structured: {
        skeletonGeneration: {
          format: "skeleton-generation-v1",
          inputHash: "in",
          contentHash: "out",
          completed: true,
          total: 2,
          steps: [
            { key: "source:0", kind: "source", content: "源段分析".repeat(1500) },
            {
              key: "episodes:1",
              kind: "episodes",
              content: "",
              episodes: [{ episode: 1, content: "第一集".repeat(1000) }],
            },
          ],
        },
      },
      version: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

beforeAll(() => {
  state.db = seed();
});

describe("read_project_state 的可增长列表分页", () => {
  it("chapter_events 不分页时自动截断到一页并给出下一页偏移", async () => {
    const page = (await stateAccess("prj_1").read("chapter_events")) as {
      items: Record<string, unknown>[];
      total: number;
      keys: string[];
      nextOffset?: number;
      warning?: string;
    };
    expect(page.total).toBe(chapterCount * eventsPerChapter);
    expect(page.items).toHaveLength(DEFAULT_STATE_PAGE_ITEMS);
    expect(page.nextOffset).toBe(DEFAULT_STATE_PAGE_ITEMS);
    expect(page.warning).toContain("truncated");
    // 事件读不带整章正文，也不带项目 id（隔离由 projectId 过滤保证，不需要回给模型）。
    expect(page.keys).not.toContain("chapterContent");
    expect(page.keys).not.toContain("projectId");
    expect(page.keys).toContain("coreEvent");
    expect(page.items.every((row) => !("chapterContent" in row))).toBe(true);
  });

  it("按 nextOffset 继续读能翻到下一页且不重复", async () => {
    const first = (await stateAccess("prj_1").read("chapter_events", {
      limit: 100,
    })) as { items: { id: string }[]; nextOffset?: number };
    const second = (await stateAccess("prj_1").read("chapter_events", {
      offset: first.nextOffset,
      limit: 100,
    })) as { items: { id: string }[] };
    expect(first.items).toHaveLength(100);
    expect(second.items[0]?.id).toBe("evt_1_10");
    expect(first.items.map((row) => row.id)).not.toContain(second.items[0]?.id);
  });

  it("读到末页时没有 nextOffset", async () => {
    const page = (await stateAccess("prj_1").read("chapter_events", {
      offset: chapterCount * eventsPerChapter - 5,
      limit: 50,
    })) as { items: unknown[]; nextOffset?: number };
    expect(page.items).toHaveLength(5);
    expect(page.nextOffset).toBeUndefined();
  });

  it("chapters 同样按页返回且不含正文", async () => {
    const page = (await stateAccess("prj_1").read("chapters")) as {
      items: Record<string, unknown>[];
      total: number;
    };
    expect(page.total).toBe(chapterCount);
    expect(page.items).toHaveLength(chapterCount);
    expect(page.items[0]).toEqual({ id: "chp_0", index: 0, title: "Chapter 1" });
  });
});

describe("read_project_state 的骨架工作区读取", () => {
  it("不带 stepKey 时只回正文与分段目录，不回检查点原文", async () => {
    const result = (await stateAccess("prj_1").read("script_workspace", {
      kind: "skeleton",
    })) as {
      content: string;
      structured?: { skeletonGeneration?: Record<string, unknown> };
      stepCatalog?: { key: string; characters: number }[];
    };
    expect(result.content).toBe("骨架正文");
    expect(result.structured?.skeletonGeneration).toMatchObject({
      completed: true,
      stepCount: 2,
    });
    expect(result.structured?.skeletonGeneration?.steps).toBeUndefined();
    // 1.2 万字符的源段分析不能出现在工具结果里——这正是撑爆窗口的部分。
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("源段分析");
    expect(serialized).not.toContain("第一集");
    expect(serialized.length).toBeLessThan(2000);
    expect(result.stepCatalog).toEqual([
      { key: "source:0", kind: "source", characters: 6000 },
      { key: "episodes:1", kind: "episodes", characters: 3000, episodes: [1] },
    ]);
  });

  it("带 stepKey 时按段分页，并把页长夹在上限内", async () => {
    const first = (await stateAccess("prj_1").read("script_workspace", {
      kind: "skeleton",
      stepKey: "source:0",
      offset: 0,
      limit: 100,
    })) as { content: string; total: number; nextOffset: number | null; stepKey: string };
    expect(first).toMatchObject({ stepKey: "source:0", total: 6000, nextOffset: 100 });
    expect(Array.from(first.content)).toHaveLength(100);

    const clamped = (await stateAccess("prj_1").read("script_workspace", {
      kind: "skeleton",
      stepKey: "source:0",
      limit: 1_000_000,
    })) as { content: string };
    expect(Array.from(clamped.content).length).toBeLessThanOrEqual(MAX_SKELETON_STEP_PAGE_CHARS);
  });

  it("未知 stepKey 回错误并指向目录读法", async () => {
    const result = (await stateAccess("prj_1").read("script_workspace", {
      kind: "skeleton",
      stepKey: "nope",
    })) as { error?: string };
    expect(result.error).toContain("Unknown skeleton stepKey");
    expect(result.error).toContain("step catalog");
  });

  it("其它工作区（strategy）维持原样返回", async () => {
    const result = (await stateAccess("prj_1").read("script_workspace", {
      kind: "strategy",
    })) as { stepCatalog?: unknown; note?: string };
    // 空策略读的既有语义：骨架已完成时给出「策略内嵌在骨架里」的说明。
    expect(result.stepCatalog).toBeUndefined();
    expect(result.note).toContain("内嵌");
  });
});
