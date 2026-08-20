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
  db.insert(mediaCandidates)
    .values([
      {
        id: "cmp_wide",
        projectId: "prj_1",
        targetKind: "video_track",
        targetId: "trk_wide",
        mediaKind: "video_composite",
        selected: true,
        state: "succeeded",
        createdAt: 1,
        selectedAt: 1,
      },
      {
        id: "cmp_vertical",
        projectId: "prj_1",
        targetKind: "video_track",
        targetId: "trk_vertical",
        mediaKind: "video_composite",
        selected: true,
        state: "succeeded",
        createdAt: 1,
        selectedAt: 1,
      },
    ])
    .run();
  db.insert(deliveryGateRuns)
    .values([
      {
        id: "gate_wide",
        projectId: "prj_1",
        candidateKind: "media_candidate",
        candidateId: "cmp_wide",
        policyVersion: "delivery-v1",
        sourceFingerprint: "wide-v1",
        status: "pass",
        createdAt: 1,
        updatedAt: 1,
        completedAt: 1,
      },
      {
        id: "gate_vertical",
        projectId: "prj_1",
        candidateKind: "media_candidate",
        candidateId: "cmp_vertical",
        policyVersion: "delivery-v1",
        sourceFingerprint: "vertical-v1",
        status: "pass",
        createdAt: 1,
        updatedAt: 1,
        completedAt: 1,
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

  it("reports a selected video without its selected composite as missing_composite", () => {
    const db = fixture();
    db.delete(mediaCandidates).where(eq(mediaCandidates.id, "cmp_vertical")).run();

    expect(clipDeliveryStatus(db, input)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "missing_composite" },
    });
  });

  it("reports the current gate failure for a selected composite", () => {
    const db = fixture();
    db.update(deliveryGateRuns)
      .set({ status: "fail", updatedAt: 2, completedAt: 2 })
      .where(eq(deliveryGateRuns.id, "gate_vertical"))
      .run();

    expect(clipDeliveryStatus(db, input)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "gate_failed" },
    });
  });

  it("reports an unchecked selected composite until its current gate passes", () => {
    const db = fixture();
    db.update(deliveryGateRuns)
      .set({ status: "unchecked", updatedAt: 2, completedAt: null })
      .where(eq(deliveryGateRuns.id, "gate_vertical"))
      .run();

    expect(clipDeliveryStatus(db, input)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "unchecked" },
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
