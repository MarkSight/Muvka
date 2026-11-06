import { resolve } from "node:path";
import { chapters, createDb, novels, projects, runMigrations, tasks, users } from "@muvka/db";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: undefined as ReturnType<typeof createDb> | undefined,
  saveAuthoredNovelSetup: vi.fn(),
  enqueueStoryBibleGenerationResult: vi.fn(),
  requireProject: vi.fn(async () => ({ id: "prj_1" })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: mocks.db ?? {} }) }));
vi.mock("@/lib/server/dataObjects/narrativeCommands", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/server/dataObjects/narrativeCommands")>();
  return {
    ...actual,
    createNovel: vi.fn(actual.createNovel),
    replaceChapters: vi.fn(actual.replaceChapters),
    saveAuthoredNovelSetup: mocks.saveAuthoredNovelSetup,
  };
});
vi.mock("@/lib/server/novelTasks", () => ({
  enqueueStoryBibleGenerationResult: mocks.enqueueStoryBibleGenerationResult,
}));
vi.mock("@/lib/server/taskSubmission", () => ({
  addTaskSubmission: vi.fn(),
  emptyTaskSubmission: vi.fn(() => ({})),
}));

import { domainFailure } from "@/lib/server/dataObjects/contracts";
import {
  createNovel,
  replaceChapters,
  saveAuthoredNovelSetup,
} from "@/lib/server/dataObjects/narrativeCommands";
import { NOVEL_PROJECT_PREFILL_VERSION } from "@muvka/shared";
import { POST as previewPOST } from "./import-preview/route";
import { POST, PUT } from "./route";

const params = { params: Promise.resolve({ projectId: "prj_1" }) };

function request(body: unknown, method = "PUT") {
  return new Request("http://localhost/api/projects/prj_1/novel", {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

describe("regression: 原创设定保存只持久化不生成（2026-10-05-novel-project-prefill）", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
    mocks.saveAuthoredNovelSetup.mockReturnValue({
      ok: true,
      value: {
        id: "nov_1",
        projectId: "prj_1",
        title: "山海录",
        idea: "",
        mode: "authored",
        setup: {
          chapterTargetWords: 2000,
          targetChapters: null,
          tone: "",
          projectPrefillVersion: NOVEL_PROJECT_PREFILL_VERSION,
        },
      },
    });
  });

  it("saves explicit empty values and returns the stored novel without queueing a task", async () => {
    const response = await PUT(
      request({
        mode: "authored",
        title: "山海录",
        idea: "",
        setup: { chapterTargetWords: 2000, targetChapters: null, tone: "" },
      }),
      params,
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      novel: {
        idea: "",
        setup: {
          targetChapters: null,
          projectPrefillVersion: NOVEL_PROJECT_PREFILL_VERSION,
        },
      },
    });
    expect(saveAuthoredNovelSetup).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ projectId: "prj_1" }),
      {
        title: "山海录",
        idea: "",
        setup: { chapterTargetWords: 2000, targetChapters: null, tone: "" },
      },
    );
    expect(mocks.enqueueStoryBibleGenerationResult).not.toHaveBeenCalled();
  });

  it("rejects invalid chapter values and imported-novel conflicts before claiming a save", async () => {
    const invalid = await PUT(
      request({ mode: "authored", title: "Title", idea: "Idea", setup: { targetChapters: 0 } }),
      params,
    );
    expect(invalid.status).toBe(400);
    expect(saveAuthoredNovelSetup).not.toHaveBeenCalled();

    mocks.saveAuthoredNovelSetup.mockReturnValue({ ok: false, code: "invalid_relation" });
    const conflict = await PUT(
      request({ mode: "authored", title: "Title", idea: "Idea", setup: {} }),
      params,
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: "novel_mode_conflict" });
    expect(mocks.enqueueStoryBibleGenerationResult).not.toHaveBeenCalled();
  });

  it("keeps project authorization on the save route", async () => {
    mocks.requireProject.mockResolvedValueOnce(null as never);
    const response = await PUT(
      request({ mode: "authored", title: "Title", idea: "Idea", setup: {} }),
      params,
    );
    expect(response.status).toBe(404);
    expect(saveAuthoredNovelSetup).not.toHaveBeenCalled();
  });

  it("returns 404 if the project disappears before the save command completes", async () => {
    mocks.saveAuthoredNovelSetup.mockReturnValueOnce({ ok: false, code: "not_found" });
    const response = await PUT(
      request({ mode: "authored", title: "Title", idea: "Idea", setup: {} }),
      params,
    );

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });
});

// 回归说明：docs/fixlog/2026-10-16-漫剧全流程故障修复.md。
describe("regression: 小说导入拒绝空白且失败不留半成品（2026-10-16-漫剧全流程故障修复）", () => {
  let db: ReturnType<typeof createDb>;

  beforeEach(() => {
    vi.clearAllMocks();
    db = createDb(":memory:");
    runMigrations(
      db,
      resolve(
        __dirname,
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "..",
        "packages",
        "db",
        "drizzle",
      ),
    );
    db.insert(users)
      .values({ id: "usr_1", name: "Creator", passwordHash: "hash", createdAt: 1 })
      .run();
    db.insert(projects)
      .values([
        { id: "prj_1", userId: "usr_1", name: "Novel", createdAt: 1, updatedAt: 1 },
        { id: "prj_other", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 },
      ])
      .run();
    db.insert(novels)
      .values({ id: "nov_other", projectId: "prj_other", title: "Other novel", createdAt: 1 })
      .run();
    db.insert(chapters)
      .values({
        id: "ch_other",
        projectId: "prj_other",
        novelId: "nov_other",
        index: 0,
        title: "Other chapter",
        content: "Untouched source",
      })
      .run();
    mocks.db = db;
    mocks.requireProject.mockResolvedValue({ id: "prj_1" });
  });

  afterEach(() => {
    db.$client.close();
    mocks.db = undefined;
  });

  function importedRows() {
    return {
      novels: db.select().from(novels).where(eq(novels.projectId, "prj_1")).all(),
      chapters: db.select().from(chapters).where(eq(chapters.projectId, "prj_1")).all(),
    };
  }

  const TWO_CHAPTERS = [
    { title: "第一章 初遇", content: "她来到城门。" },
    { title: "第二章 重逢", content: "他打开城门。" },
  ];
  const ONE_CHAPTER = [{ title: "第一章", content: "正文" }];

  function importRequest(chapters: unknown, extra: Record<string, unknown> = {}) {
    return request({ mode: "import", title: "山海录", author: "作者", chapters, ...extra }, "POST");
  }

  it.each([
    [[]],
    [null],
    [42],
    [[{ title: "", content: "正文" }]],
    [[{ title: "第一章", content: "" }]],
    [[{ title: "第一章", content: "正文", extra: 1 }]],
  ])("rejects invalid chapters %j before any domain write", async (chapters) => {
    const response = await POST(importRequest(chapters), params);

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_input" });
    expect(createNovel).not.toHaveBeenCalled();
    expect(replaceChapters).not.toHaveBeenCalled();
    expect(importedRows()).toEqual({ novels: [], chapters: [] });
  });

  it("rejects the removed text field with 400 and writes nothing", async () => {
    const response = await POST(importRequest(ONE_CHAPTER, { text: "第一章\n正文" }), params);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_input" });
    expect(createNovel).not.toHaveBeenCalled();
    expect(importedRows()).toEqual({ novels: [], chapters: [] });
  });

  it("rejects malformed JSON without creating a novel", async () => {
    const response = await POST(
      new Request("http://localhost/api/projects/prj_1/novel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      }),
      params,
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_input" });
    expect(createNovel).not.toHaveBeenCalled();
    expect(importedRows()).toEqual({ novels: [], chapters: [] });
  });

  it("preserves the source-lock rejection without importing a partial novel", async () => {
    db.insert(tasks)
      .values({
        id: "task_skeleton",
        projectId: "prj_1",
        type: "creative_document_generation",
        state: "pending",
        payload: { target: "skeleton" },
        createdAt: 1,
      })
      .run();
    const response = await POST(importRequest(ONE_CHAPTER), params);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "skeleton_source_locked" });
    expect(replaceChapters).not.toHaveBeenCalled();
    expect(importedRows()).toEqual({ novels: [], chapters: [] });
  });
  it("imports normal chapter content in story order without touching other projects", async () => {
    const othersBefore = {
      novels: db.select().from(novels).where(eq(novels.projectId, "prj_other")).all(),
      chapters: db.select().from(chapters).where(eq(chapters.projectId, "prj_other")).all(),
    };
    const response = await POST(importRequest(TWO_CHAPTERS), params);

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      novel: { title: "山海录", author: "作者", mode: "import", projectId: "prj_1" },
      chapterCount: 2,
    });
    const rows = db
      .select()
      .from(chapters)
      .where(eq(chapters.projectId, "prj_1"))
      .orderBy(asc(chapters.index))
      .all();
    expect(
      rows.map(({ novelId, index, title, content, wordCount }) => ({
        novelId,
        index,
        title,
        content,
        wordCount,
      })),
    ).toEqual([
      {
        novelId: body.novel.id,
        index: 0,
        title: "第一章 初遇",
        content: "她来到城门。",
        wordCount: 6,
      },
      {
        novelId: body.novel.id,
        index: 1,
        title: "第二章 重逢",
        content: "他打开城门。",
        wordCount: 6,
      },
    ]);
    expect(db.select().from(novels).where(eq(novels.projectId, "prj_other")).all()).toEqual(
      othersBefore.novels,
    );
    expect(db.select().from(chapters).where(eq(chapters.projectId, "prj_other")).all()).toEqual(
      othersBefore.chapters,
    );
    expect(mocks.enqueueStoryBibleGenerationResult).not.toHaveBeenCalled();
  });

  it("rolls back both novel and chapter writes when the chapter command returns failure", async () => {
    const actual = await vi.importActual<
      typeof import("@/lib/server/dataObjects/narrativeCommands")
    >("@/lib/server/dataObjects/narrativeCommands");
    vi.mocked(replaceChapters).mockImplementationOnce((...args) => {
      expect(actual.replaceChapters(...args).ok).toBe(true);
      return domainFailure("operation_failed", "Injected chapter save failure");
    });
    const othersBefore = db
      .select()
      .from(chapters)
      .where(eq(chapters.projectId, "prj_other"))
      .all();
    const response = await POST(importRequest(TWO_CHAPTERS), params);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "operation_failed" });
    expect(importedRows()).toEqual({ novels: [], chapters: [] });
    expect(db.select().from(chapters).where(eq(chapters.projectId, "prj_other")).all()).toEqual(
      othersBefore,
    );
  });

  it("rolls back the novel and chapters when persistence throws after writing", async () => {
    const actual = await vi.importActual<
      typeof import("@/lib/server/dataObjects/narrativeCommands")
    >("@/lib/server/dataObjects/narrativeCommands");
    vi.mocked(replaceChapters).mockImplementationOnce((...args) => {
      expect(actual.replaceChapters(...args).ok).toBe(true);
      throw new Error("Injected persistence exception");
    });

    await expect(POST(importRequest(ONE_CHAPTER), params)).rejects.toThrow(
      "Injected persistence exception",
    );
    expect(importedRows()).toEqual({ novels: [], chapters: [] });
  });
  it.each(["unauthenticated", "other-user-project"])(
    "keeps %s imports unauthorized with no writes",
    async () => {
      mocks.requireProject.mockResolvedValueOnce(null as never);
      const before = {
        novels: db.select().from(novels).all(),
        chapters: db.select().from(chapters).all(),
      };
      const response = await POST(importRequest(ONE_CHAPTER), params);

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "not_found" });
      expect(createNovel).not.toHaveBeenCalled();
      expect(replaceChapters).not.toHaveBeenCalled();
      expect({
        novels: db.select().from(novels).all(),
        chapters: db.select().from(chapters).all(),
      }).toEqual(before);
    },
  );

  it("preview then confirm writes exactly the confirmed chapters in order with matching boundaries", async () => {
    const text =
      "第一章 初遇\n她来到城门。\n\n第二章 重逢\n他打开城门。\n\n第三章 离别\n风吹过城门。";
    const previewResponse = await previewPOST(
      new Request("http://localhost/api/projects/prj_1/novel/import-preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      }),
      params,
    );
    const preview = (await previewResponse.json()) as {
      segments: { role: string; title: string; content: string }[];
    };
    // 用户在预览里删掉第二章再确认：服务端只写确认过的章节。
    const confirmed = preview.segments
      .filter((s) => s.role === "chapter" && !s.title.includes("重逢"))
      .map((s) => ({ title: s.title, content: s.content }));

    const response = await POST(importRequest(confirmed), params);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ chapterCount: 2 });
    const rows = db
      .select()
      .from(chapters)
      .where(eq(chapters.projectId, "prj_1"))
      .orderBy(asc(chapters.index))
      .all();
    expect(rows.map((row) => [row.index, row.title, row.content, row.wordCount])).toEqual([
      [0, "第一章 初遇", "她来到城门。", 6],
      [1, "第三章 离别", "风吹过城门。", 6],
    ]);
  });
});
