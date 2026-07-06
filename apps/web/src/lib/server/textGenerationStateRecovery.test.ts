import { join } from "node:path";
import { chapters, createDb, novels, projects, runMigrations, tasks, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { repairStaleTextGenerationStates } from "./textGenerationStateRecovery";

function makeDb() {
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
      idea: "",
      styleId: "",
      setup: {},
      status: "writing",
      createdAt: 1,
    })
    .run();
  return db;
}

function insertChapter(
  db: ReturnType<typeof makeDb>,
  id: string,
  writeState: string,
  writeError: string | null = null,
) {
  db.insert(chapters)
    .values({
      id,
      novelId: "nvl_1",
      projectId: "prj_1",
      index: id === "chp_1" ? 1 : 2,
      title: id,
      content: "",
      wordCount: 0,
      outline: "",
      summary: "",
      writeState,
      writeError,
      eventState: "idle",
      eventError: null,
    })
    .run();
}

describe("repairStaleTextGenerationStates", () => {
  it("settles interrupted chapter writing states when no active task owns the chapter", () => {
    const db = makeDb();
    insertChapter(db, "chp_1", "generating", "output_limit");

    expect(repairStaleTextGenerationStates(db)).toEqual({ writeStates: 1, eventStates: 0 });
    expect(db.select().from(chapters).get()).toMatchObject({
      writeState: "failed",
      writeError: "output_limit",
    });
  });

  it("keeps active chapter writing states while their task is still pending or running", () => {
    const db = makeDb();
    insertChapter(db, "chp_1", "generating");
    db.insert(tasks)
      .values({
        id: "tsk_1",
        projectId: "prj_1",
        type: "chapter_writing",
        relatedObject: { kind: "chapter", id: "chp_1" },
        description: "",
        state: "pending",
        retryCount: 0,
        maxRetries: 2,
        payload: {},
        createdAt: 1,
      })
      .run();

    expect(repairStaleTextGenerationStates(db)).toEqual({ writeStates: 0, eventStates: 0 });
    expect(db.select().from(chapters).get()).toMatchObject({ writeState: "generating" });
  });
});
