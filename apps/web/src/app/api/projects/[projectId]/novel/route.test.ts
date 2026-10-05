import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  saveAuthoredNovelSetup: vi.fn(),
  enqueueStoryBibleGenerationResult: vi.fn(),
  requireProject: vi.fn(async () => ({ id: "prj_1" })),
}));

vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: {} }) }));
vi.mock("@/lib/server/dataObjects/narrativeCommands", () => ({
  createNovel: vi.fn(),
  replaceChapters: vi.fn(),
  saveAuthoredNovelSetup: mocks.saveAuthoredNovelSetup,
}));
vi.mock("@/lib/server/novelTasks", () => ({
  enqueueStoryBibleGenerationResult: mocks.enqueueStoryBibleGenerationResult,
}));
vi.mock("@/lib/server/taskSubmission", () => ({
  addTaskSubmission: vi.fn(),
  emptyTaskSubmission: vi.fn(() => ({})),
}));
vi.mock("@markartland/db", () => ({ novels: { projectId: {} } }));

import { saveAuthoredNovelSetup } from "@/lib/server/dataObjects/narrativeCommands";
import { NOVEL_PROJECT_PREFILL_VERSION } from "@markartland/shared";
import { PUT } from "./route";

const params = { params: Promise.resolve({ projectId: "prj_1" }) };

function request(body: unknown) {
  return new Request("http://localhost/api/projects/prj_1/novel", {
    method: "PUT",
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
