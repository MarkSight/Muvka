import { join } from "node:path";
import {
  createDb,
  deliveryGateRuns,
  mediaCandidates,
  projects,
  runMigrations,
  users,
  videoTracks,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { resolveTrackAspect } from "./trackAspect";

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
      intro: "",
      projectType: "game_promo",
      videoRatio: "4:3",
      imageQuality: "1080p",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({ id: "trk_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}

describe("resolveTrackAspect", () => {
  it("uses the request layer first", () => {
    const db = fixture();
    expect(
      resolveTrackAspect(db, "prj_1", "trk_1", { aspect: "16:9", resolution: "720p" }),
    ).toEqual({
      aspect: "16:9",
      resolution: "720p",
      source: "request",
    });
  });

  it("uses the track layer when the request is absent", () => {
    const db = fixture();
    db.update(videoTracks).set({ aspectRatio: "1:1", resolution: "480p" }).run();
    expect(resolveTrackAspect(db, "prj_1", "trk_1")).toEqual({
      aspect: "1:1",
      resolution: "480p",
      source: "track",
    });
  });

  it("uses the project layer when the legacy track columns are null", () => {
    const db = fixture();
    expect(resolveTrackAspect(db, "prj_1", "trk_1")).toEqual({
      aspect: "4:3",
      resolution: "1080p",
      source: "project",
    });
  });

  it("falls back to product defaults when project and track are absent", () => {
    const db = fixture();
    db.delete(projects).run();
    expect(resolveTrackAspect(db, "prj_1", "trk_missing")).toEqual({
      aspect: "9:16",
      resolution: "720p",
      source: "default",
    });
  });
});
