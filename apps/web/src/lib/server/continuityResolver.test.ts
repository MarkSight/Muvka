import {
  assets,
  mediaAssetVersions,
  storyboardAssets,
  storyboards,
  videoTracks,
} from "@markartland/db";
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
        // D-313：同框两个角色时必需参考是两张角色板，场景只以文字提及。
        required: false,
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
        required: false,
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
    // 只有前 2 位必需参考缺图会 fail-closed；其余是只进文字的提及。
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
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
      .set({
        generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.linRaincoat,
        sheetConfirmedImagePath: VISUAL_CONTINUITY_FIXTURE.images.linRaincoat,
      })
      .where(eq(assets.id, "char_qiao"))
      .run();
    // 场景挪到队尾，前 2 位必需参考就是两个角色（无场景时取前两个角色）。
    db.delete(storyboardAssets).where(eq(storyboardAssets.id, "sba_shot_ep1_01_scene")).run();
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

describe("storyboard required visual references are capped at two", () => {
  const projectId = VISUAL_CONTINUITY_FIXTURE.projectId;
  const resolve = (db: ReturnType<typeof createVisualContinuityNovelFixture>, id: string) =>
    resolveStoryboardContinuityReferences(db, { projectId, storyboardId: id });

  function attachFive(db: ReturnType<typeof createVisualContinuityNovelFixture>) {
    db.delete(storyboardAssets).where(eq(storyboardAssets.storyboardId, "shot_ep1_01")).run();
    // 旧数据：角色在前，场景排第三。
    const order = [
      "char_lin",
      "char_qiao",
      "scene_station_day",
      "prop_brass_key",
      "prop_red_lantern",
    ];
    db.insert(storyboardAssets)
      .values(
        order.map((assetId, index) => ({
          id: `sba_five_${index}`,
          projectId,
          storyboardId: "shot_ep1_01",
          assetId,
          assetKind: "asset",
          order: index,
        })),
      )
      .run();
  }

  it("D-313: two characters in frame take both character boards as required, scene and props are text mentions", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    attachFive(db);
    const result = resolve(db, "shot_ep1_01");
    const required = result.references.filter((reference) => reference.required);
    expect(required.map((reference) => reference.subjectIds[0])).toEqual(["char_lin", "char_qiao"]);
    const mentions = result.references.filter((reference) => !reference.required);
    expect(mentions).toHaveLength(3);
    expect(mentions.every((reference) => reference.modality === "text")).toBe(true);
    expect(mentions.every((reference) => reference.location === null)).toBe(true);
    expect(result.status).toBe("ready");
  });

  it("still fails closed when one of the two required references has no image", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    attachFive(db);
    db.update(assets)
      .set({ generatedImagePath: null, referenceImagePath: null, filePath: null })
      .where(eq(assets.id, "char_qiao"))
      .run();
    const result = resolve(db, "shot_ep1_01");
    expect(result.status).toBe("unavailable");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ code: "reference_unavailable", sourceId: "char_qiao" }),
    );
  });

  it("does not fail when only a mentioned asset has no image", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    attachFive(db);
    db.update(assets)
      .set({ generatedImagePath: null, referenceImagePath: null, filePath: null })
      .where(eq(assets.id, "prop_red_lantern"))
      .run();
    expect(resolve(db, "shot_ep1_01").status).toBe("ready");
  });

  it("角色设定板未确认时引用被当作缺失并给出 character_sheet_unconfirmed", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    db.update(assets).set({ sheetConfirmedImagePath: null }).where(eq(assets.id, "char_lin")).run();
    const result = resolveStoryboardContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      storyboardId: "shot_ep1_01",
    });
    expect(result.status).toBe("unavailable");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "character_sheet_unconfirmed",
        sourceId: "drv_lin_raincoat",
      }),
    );
    expect(result.diagnostics.map((entry) => entry.code)).not.toContain("reference_unavailable");
    const identity = result.references.find(
      (reference) => reference.sourceId === "drv_lin_raincoat",
    );
    expect(identity).toMatchObject({ location: null, verification: "missing" });
  });

  it("设定板确认后又被重新生成，视频轨引用同样被拦下", () => {
    const db = createVisualContinuityNovelFixture();
    registerFixtureMedia(db);
    db.update(assets)
      .set({ generatedImagePath: VISUAL_CONTINUITY_FIXTURE.images.qiao })
      .where(eq(assets.id, "char_lin"))
      .run();
    const result = resolveVideoTrackContinuityReferences(db, {
      projectId: VISUAL_CONTINUITY_FIXTURE.projectId,
      videoTrackId: VISUAL_CONTINUITY_FIXTURE.trackId,
    });
    expect(result.status).toBe("unavailable");
    expect(result.diagnostics.map((entry) => entry.code)).toContain("character_sheet_unconfirmed");
  });
});
