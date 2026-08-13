import { join } from "node:path";
import { chapters, createDb, novels, projects, runMigrations, users } from "@markartland/db";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ db: undefined as ReturnType<typeof createDb> | undefined }));

vi.mock("@/lib/server/guard", () => ({
  requireProject: vi.fn(async () => ({ id: "prj_1" })),
}));
vi.mock("@/lib/server/context", () => ({
  serverContext: vi.fn(() => ({ db: mocks.db })),
}));

import { POST } from "./route";

function request(body: unknown): Request {
  return new Request("http://localhost/api/projects/prj_1/novel/chapters/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function seedDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(
      __dirname,
      "..",
      "..",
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
  db.insert(chapters)
    .values(
      ["chp_1", "chp_2", "chp_3"].map((id, index) => ({
        id,
        novelId: "nvl_1",
        projectId: "prj_1",
        index,
        title: `Chapter ${index + 1}`,
        content: `content ${index + 1}`,
        wordCount: 10,
      })),
    )
    .run();
  return db;
}

async function responseBody(response: Response) {
  return response.json();
}

describe("POST /novel/chapters/reorder", () => {
  beforeEach(() => {
    mocks.db = seedDb();
  });

  it("reorders a flat novel list in one transaction", async () => {
    const response = await POST(request({ orderedChapterIds: ["chp_3", "chp_1", "chp_2"] }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });

    expect(response.status).toBe(200);
    expect(await responseBody(response)).toEqual({
      orderedChapterIds: ["chp_3", "chp_1", "chp_2"],
    });
    expect(
      mocks.db
        ?.select({ id: chapters.id, index: chapters.index })
        .from(chapters)
        .all()
        .sort((a, b) => a.index - b.index),
    ).toEqual([
      { id: "chp_3", index: 0 },
      { id: "chp_1", index: 1 },
      { id: "chp_2", index: 2 },
    ]);
  });

  it.each([
    [null, "invalid_payload"],
    [{ orderedChapterIds: "chp_1" }, "invalid_payload"],
    [{ orderedChapterIds: ["chp_1", 2, "chp_3"] }, "invalid_payload"],
  ])("rejects malformed payload %#", async (body, error) => {
    const response = await POST(request(body), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });
    expect(response.status).toBe(400);
    expect(await responseBody(response)).toEqual({ error });
  });

  it.each([
    [["chp_1", "chp_2"], "count_mismatch"],
    [["chp_1", "chp_1", "chp_2"], "count_mismatch"],
    [["chp_1", "chp_2", "missing"], "unknown_chapter"],
  ])("rejects invalid chapter permutations %#", async (orderedChapterIds, error) => {
    const before = mocks.db
      ?.select({ id: chapters.id, index: chapters.index })
      .from(chapters)
      .all();
    const response = await POST(request({ orderedChapterIds }), {
      params: Promise.resolve({ projectId: "prj_1" }),
    });

    expect(response.status).toBe(400);
    expect(await responseBody(response)).toEqual({ error });
    expect(
      mocks.db?.select({ id: chapters.id, index: chapters.index }).from(chapters).all(),
    ).toEqual(before);
  });
});
