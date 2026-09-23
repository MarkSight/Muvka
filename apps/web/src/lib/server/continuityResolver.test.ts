import { assets, mediaAssetVersions, storyboards, videoTracks } from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  VISUAL_CONTINUITY_FIXTURE,
  createVisualContinuityNovelFixture,
} from "./__fixtures__/visualContinuityNovel";
import {
  resolveStoryboardContinuityReferences,
  resolveVideoTrackContinuityReferences,
} from "./continuityResolver";

function registerFixtureMedia(db: ReturnType<typeof createVisualContinuityNovelFixture>) {
  const locations = Object.values(VISUAL_CONTINUITY_FIXTURE.images);
  db.insert(mediaAssetVersions)
    .values(
      locations.map((dataRef, index) => ({
        id: `media-${index}`,
        ownerUserId: "usr_visual",
        dataRef,
        sha256: `sha256-${index}`,
        byteLength: 100 + index,
        mediaKind: "image",
        mediaType: "image/png",
        createdAt: 1,
      })),
    )
    .run();
}

describe("full-semantic continuity resolver", () => {
  it("keeps scene, effective characters and prop in stable semantic order", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    const result = resolveStoryboardContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      storyboardId: "shot_ep1_01",
    });
    expect(result.status).toBe("ready");
    expect(result.diagnostics).toEqual([]);
    expect(
      result.references.map((reference) => ({
        role: reference.semanticRole,
        sourceId: reference.sourceId,
        subjectIds: reference.subjectIds,
        required: reference.required,
        order: reference.order,
      })),
    ).toEqual([
      {
        role: "scene",
        sourceId: "scene_station_day",
        subjectIds: ["scene_station_day"],
        required: true,
        order: 0,
      },
      {
        role: "identity",
        sourceId: "drv_lin_raincoat",
        subjectIds: ["char_lin"],
        required: true,
        order: 1,
      },
      {
        role: "identity",
        sourceId: "char_qiao",
        subjectIds: ["char_qiao"],
        required: true,
        order: 2,
      },
      {
        role: "prop",
        sourceId: "prop_brass_key",
        subjectIds: ["prop_brass_key"],
        required: true,
        order: 3,
      },
    ]);
  });

  it("resolves all member shots, deduplicates bodies and preserves frame subjects", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    const result = resolveVideoTrackContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      videoTrackId: VISUAL_CONTINUITY_FIXTURE.trackId,
    });
    expect(result.status).toBe("ready");
    expect(result.references.map((reference) => reference.semanticRole)).toEqual([
      "scene",
      "identity",
      "identity",
      "prop",
      "first_frame",
    ]);
    expect(result.references.at(-1)).toMatchObject({
      sourceId: "shot_ep1_01",
      semanticRole: "first_frame",
      subjectIds: ["char_lin", "char_qiao", "prop_brass_key", "scene_station_day"],
    });
  });

  it("fails closed instead of dropping a required image with no immutable hash", () => {
    const result = resolveStoryboardContinuityReferences(createVisualContinuityNovelFixture(), {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      storyboardId: "shot_ep1_01",
    });
    expect(result.status).toBe("unavailable");
    expect(result.references).toHaveLength(4);
    expect(result.references.every((reference) => reference.contentHash === null)).toBe(true);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
      "reference_unavailable",
      "reference_unavailable",
      "reference_unavailable",
      "reference_unavailable",
    ]);
  });

  it("marks JSON fallback as unverifiable while retaining typed roles", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    db.insert(storyboards)
      .values({
        id: "legacy-shot",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        scriptEpisodeId: null,
        episode: 3,
        order: 0,
        relatedAssetIds: ["scene_station_day", "char_qiao", "prop_brass_key"],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const result = resolveStoryboardContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      storyboardId: "legacy-shot",
    });
    expect(result.status).toBe("unverifiable");
    expect(result.references.map((reference) => reference.semanticRole)).toEqual([
      "scene",
      "identity",
      "prop",
    ]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "legacy_storyboard_assets", sourceId: "legacy-shot" }),
    );
  });

  it("merges subject duties when one identity body serves two characters", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    db.update(assets)
      .set({ generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.linRaincoat })
      .where(eq(assets.id, "char_qiao"))
      .run();
    const result = resolveStoryboardContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      storyboardId: "shot_ep1_01",
    });
    const identities = result.references.filter(
      (reference) => reference.semanticRole === "identity",
    );
    expect(identities).toHaveLength(1);
    expect(identities[0]?.subjectIds).toEqual(["char_lin", "char_qiao"]);
  });

  it("keeps project scope and normalized joins authoritative", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    expect(
      resolveStoryboardContinuityReferences(db, {
        projectId: "another-project",
        storyboardId: "shot_ep1_01",
      }),
    ).toMatchObject({ status: "unavailable", diagnostics: [{ code: "not_found" }] });

    db.update(storyboards)
      .set({ relatedAssetIds: ["prop_red_lantern"] })
      .where(eq(storyboards.id, "shot_ep1_01"))
      .run();
    const normalized = resolveStoryboardContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      storyboardId: "shot_ep1_01",
    });
    expect(normalized.references.some((reference) => reference.sourceId === "prop_brass_key")).toBe(
      true,
    );
    expect(
      normalized.references.some((reference) => reference.sourceId === "prop_red_lantern"),
    ).toBe(false);
  });

  it("marks legacy track references without inventing frame semantics", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    db.insert(videoTracks)
      .values({
        id: "legacy-track",
        projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
        order: 8,
        referenceAssetIds: ["scene_station_day", "prop_brass_key"],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const result = resolveVideoTrackContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      videoTrackId: "legacy-track",
    });
    expect(result.status).toBe("unverifiable");
    expect(result.references.map((reference) => reference.semanticRole)).toEqual(["scene", "prop"]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "legacy_track_references" }),
    );
  });
});
