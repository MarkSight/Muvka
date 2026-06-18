import { join } from "node:path";
import {
  createDb,
  mediaCandidates,
  projects,
  runMigrations,
  storyboards,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { recordMediaCandidate, selectMediaCandidate } from "./mediaCandidates";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedProject(db: ReturnType<typeof makeDb>) {
  db.insert(users)
    .values({
      id: "usr_1",
      name: "User",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Project",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("media candidates", () => {
  it("keeps generated storyboard image candidates and switches the selected path", () => {
    const db = makeDb();
    seedProject(db);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: null,
        episode: 1,
        sceneNo: 1,
        order: 0,
        durationSec: 3,
        visualPrompt: "prompt",
        videoDesc: {},
        relatedAssetIds: [],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const first = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: "storage/images/first.png",
      state: "succeeded",
      select: true,
      createdAt: 10,
    });
    const second = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: "storage/images/second.png",
      state: "succeeded",
      select: true,
      createdAt: 20,
    });

    expect(db.select().from(mediaCandidates).all()).toHaveLength(2);
    expect(db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.imagePath).toBe(
      "storage/images/second.png",
    );

    selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: first.id,
      selectedAt: 30,
    });

    const candidates = db.select().from(mediaCandidates).all();
    expect(candidates.find((candidate) => candidate.id === first.id)?.selected).toBe(true);
    expect(candidates.find((candidate) => candidate.id === second.id)?.selected).toBe(false);
    expect(db.select().from(storyboards).where(eq(storyboards.id, "sb_1")).get()?.imagePath).toBe(
      "storage/images/first.png",
    );
  });

  it("keeps repeated selection of the current candidate idempotent", () => {
    const db = makeDb();
    seedProject(db);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: null,
        episode: 1,
        sceneNo: 1,
        order: 0,
        durationSec: 3,
        visualPrompt: "prompt",
        videoDesc: {},
        relatedAssetIds: [],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const candidate = recordMediaCandidate(db, {
      projectId: "prj_1",
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "image",
      filePath: "storage/images/selected.png",
      state: "succeeded",
      select: true,
      createdAt: 10,
    });
    const first = selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      selectedAt: 20,
    });
    const storyboardAfterFirst = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.id, "sb_1"))
      .get();
    const second = selectMediaCandidate(db, {
      projectId: "prj_1",
      candidateId: candidate.id,
      selectedAt: 30,
    });
    const storyboardAfterSecond = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.id, "sb_1"))
      .get();

    expect(first).toEqual(second);
    expect(second.candidate?.selectedAt).toBe(10);
    expect(storyboardAfterSecond?.updatedAt).toBe(storyboardAfterFirst?.updatedAt);
  });
});
