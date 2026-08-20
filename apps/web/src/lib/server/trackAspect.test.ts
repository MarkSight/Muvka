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
import { clipDeliveryStatus, resolveTrackAspect } from "./trackAspect";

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

const clipInput = {
  projectId: "prj_1",
  scriptEpisodeId: "episode_1",
  aspects: ["16:9", "9:16"] as const,
};

function clipFixture(options: { includeWide?: boolean; includeVertical?: boolean } = {}) {
  const db = fixture();
  const includeWide = options.includeWide ?? true;
  const includeVertical = options.includeVertical ?? true;

  db.delete(videoTracks).run();

  if (includeWide) {
    db.insert(videoTracks)
      .values({
        id: "trk_wide",
        projectId: clipInput.projectId,
        scriptEpisodeId: clipInput.scriptEpisodeId,
        order: 0,
        selectedCandidateId: "video_wide",
        aspectRatio: "16:9",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  if (includeVertical) {
    db.insert(videoTracks)
      .values({
        id: "trk_vertical",
        projectId: clipInput.projectId,
        scriptEpisodeId: clipInput.scriptEpisodeId,
        order: 1,
        selectedCandidateId: "video_vertical",
        aspectRatio: "9:16",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  const tracks = [
    includeWide && { id: "trk_wide", aspect: "wide" },
    includeVertical && { id: "trk_vertical", aspect: "vertical" },
  ].filter((track): track is { id: string; aspect: "wide" | "vertical" } => Boolean(track));
  if (tracks.length > 0) {
    db.insert(mediaCandidates)
      .values(
        tracks.map((track) => ({
          id: `cmp_${track.aspect}`,
          projectId: clipInput.projectId,
          targetKind: "video_track",
          targetId: track.id,
          mediaKind: "video_composite",
          selected: true,
          state: "succeeded",
          createdAt: 1,
          selectedAt: 1,
        })),
      )
      .run();
    db.insert(deliveryGateRuns)
      .values(
        tracks.map((track) => ({
          id: `gate_${track.aspect}`,
          projectId: clipInput.projectId,
          candidateKind: "media_candidate",
          candidateId: `cmp_${track.aspect}`,
          policyVersion: "delivery-v1",
          sourceFingerprint: `${track.aspect}-v1`,
          status: "pass",
          createdAt: 1,
          updatedAt: 1,
          completedAt: 1,
        })),
      )
      .run();
  }

  return db;
}

describe("clipDeliveryStatus", () => {
  it("reports complete when every recipe aspect has a selected candidate", () => {
    expect(clipDeliveryStatus(clipFixture(), clipInput)).toEqual({
      complete: true,
      missingAspects: [],
      blockers: {},
    });
  });

  it("reports the missing 9:16 aspect when only the wide track is selected", () => {
    const db = clipFixture({ includeVertical: false });
    expect(clipDeliveryStatus(db, clipInput)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "missing_video" },
    });
  });

  it("reports a selected video without its selected composite as missing_composite", () => {
    const db = clipFixture();
    db.delete(mediaCandidates).where(eq(mediaCandidates.id, "cmp_vertical")).run();

    expect(clipDeliveryStatus(db, clipInput)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "missing_composite" },
    });
  });

  it("reports the current gate failure for a selected composite", () => {
    const db = clipFixture();
    db.update(deliveryGateRuns)
      .set({ status: "fail", updatedAt: 2, completedAt: 2 })
      .where(eq(deliveryGateRuns.id, "gate_vertical"))
      .run();

    expect(clipDeliveryStatus(db, clipInput)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "gate_failed" },
    });
  });

  it("reports an unchecked selected composite until its current gate passes", () => {
    const db = clipFixture();
    db.update(deliveryGateRuns)
      .set({ status: "unchecked", updatedAt: 2, completedAt: null })
      .where(eq(deliveryGateRuns.id, "gate_vertical"))
      .run();

    expect(clipDeliveryStatus(db, clipInput)).toMatchObject({
      complete: false,
      missingAspects: ["9:16"],
      blockers: { "9:16": "unchecked" },
    });
  });

  it("reports every recipe aspect when the clip has no matching tracks", () => {
    expect(
      clipDeliveryStatus(clipFixture({ includeWide: false, includeVertical: false }), clipInput),
    ).toMatchObject({
      complete: false,
      missingAspects: ["16:9", "9:16"],
      blockers: { "16:9": "missing_video", "9:16": "missing_video" },
    });
  });
});
