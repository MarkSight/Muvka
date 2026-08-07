import { join } from "node:path";
import { createDb, projects, runMigrations, users, videoTracks } from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { clipDeliveryStatus } from "./trackAspect";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Promo",
      projectType: "game_promo",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values([
      {
        id: "trk_wide",
        projectId: "prj_1",
        scriptEpisodeId: "episode_1",
        order: 0,
        selectedCandidateId: "video_wide",
        aspectRatio: "16:9",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "trk_vertical",
        projectId: "prj_1",
        scriptEpisodeId: "episode_1",
        order: 1,
        selectedCandidateId: "video_vertical",
        aspectRatio: "9:16",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  return db;
}

const input = {
  projectId: "prj_1",
  scriptEpisodeId: "episode_1",
  aspects: ["16:9", "9:16"] as const,
};

describe("clipDeliveryStatus", () => {
  it("reports complete when every recipe aspect has a selected candidate", () => {
    const db = fixture();

    expect(clipDeliveryStatus(db, input)).toEqual({
      complete: true,
      missingAspects: [],
      blockers: {},
    });
  });

  it("reports the missing 9:16 aspect when its selected candidate is absent", () => {
    const db = fixture();
    db.update(videoTracks)
      .set({ selectedCandidateId: null })
      .where(eq(videoTracks.id, "trk_vertical"))
      .run();
    expect(clipDeliveryStatus(db, input)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "missing_video" },
    });
  });

  it("reports both recipe aspects when the clip has no tracks", () => {
    const db = fixture();
    db.delete(videoTracks).run();

    expect(clipDeliveryStatus(db, input)).toMatchObject({
      complete: false,
      missingAspects: ["16:9", "9:16"],
      blockers: { "16:9": "missing_video", "9:16": "missing_video" },
    });
  });
});
