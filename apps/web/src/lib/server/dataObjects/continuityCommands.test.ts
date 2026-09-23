import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  episodeCharacterBindings,
  mediaAssetVersions,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  bootstrapEpisodeCharacterBinding,
  resolveEffectiveCharacterBinding,
} from "./continuityCommands";

function visualSpec(canonicalName: string, aliases: string[] = []) {
  return {
    visualSpec: {
      version: 1 as const,
      kind: "character" as const,
      canonicalName,
      aliases,
      sourceRefs: [],
      lockedFields: [],
      negativeTraits: [],
      immutableTraits: [],
      defaultCostume: [],
      signatureMarks: [],
    },
  };
}

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values([
      { id: "project", userId: "usr", name: "Main", createdAt: 1, updatedAt: 1 },
      { id: "foreign", userId: "usr", name: "Other", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(scriptEpisodes)
    .values([
      { id: "episode", projectId: "project", episode: 1, createdAt: 1, updatedAt: 1 },
      { id: "foreign-episode", projectId: "foreign", episode: 1, createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "hero",
        projectId: "project",
        type: "character",
        name: "Lin",
        structured: visualSpec("Lin", ["Captain"]),
        generatedImagePath: "images/hero.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "companion",
        projectId: "project",
        type: "character",
        name: "Mo",
        generatedImagePath: "images/companion.png",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "missing-image",
        projectId: "project",
        type: "character",
        name: "No Image",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "foreign-hero",
        projectId: "foreign",
        type: "character",
        name: "Foreign",
        generatedImagePath: "images/foreign.png",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  db.insert(derivedAssets)
    .values([
      {
        id: "episode-costume",
        projectId: "project",
        baseAssetId: "hero",
        kind: "costume",
        name: "Episode costume",
        generatedImagePath: "images/episode-costume.png",
        createdAt: 1,
      },
      {
        id: "shot-costume",
        projectId: "project",
        baseAssetId: "hero",
        kind: "costume",
        name: "Shot costume",
        generatedImagePath: "images/shot-costume.png",
        createdAt: 1,
      },
      {
        id: "companion-costume",
        projectId: "project",
        baseAssetId: "companion",
        kind: "costume",
        name: "Wrong base",
        generatedImagePath: "images/wrong.png",
        createdAt: 1,
      },
    ])
    .run();
  db.insert(mediaAssetVersions)
    .values({
      id: "media-hero",
      ownerUserId: "usr",
      dataRef: "images/hero.png",
      sha256: "sha256-hero",
      byteLength: 100,
      mediaKind: "image",
      mediaType: "image/png",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "shot",
      projectId: "project",
      scriptEpisodeId: "episode",
      order: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const context = (projectId = "project") => ({
  projectId,
  actor: "user" as const,
  source: "api" as const,
  operationId: `op-${projectId}`,
});

describe("effective episode character bindings", () => {
  it("falls back to the base asset and reports immutable content availability", () => {
    const result = resolveEffectiveCharacterBinding(makeDb(), context(), {
      scriptEpisodeId: "episode",
      characterAssetId: "hero",
    });
    expect(result).toEqual({
      ok: true,
      value: {
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
        effectiveAssetKind: "asset",
        effectiveAssetId: "hero",
        source: "base_asset",
        imagePath: "images/hero.png",
        contentHash: "sha256-hero",
        contentAvailability: "image_and_hash",
      },
    });
  });

  it("applies episode binding above base and storyboard derived override above episode", () => {
    const db = makeDb();
    db.insert(episodeCharacterBindings)
      .values({
        id: "binding",
        projectId: "project",
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
        boundAssetKind: "derived_asset",
        boundAssetId: "episode-costume",
      })
      .run();
    expect(
      resolveEffectiveCharacterBinding(db, context(), {
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
      }),
    ).toMatchObject({
      ok: true,
      value: {
        effectiveAssetId: "episode-costume",
        source: "episode_binding",
        contentAvailability: "image_only",
      },
    });

    db.insert(storyboardAssets)
      .values({
        id: "shot-binding",
        projectId: "project",
        storyboardId: "shot",
        assetId: "shot-costume",
        assetKind: "derived_asset",
        order: 1,
      })
      .run();
    expect(
      resolveEffectiveCharacterBinding(db, context(), {
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
        storyboardId: "shot",
      }),
    ).toMatchObject({
      ok: true,
      value: { effectiveAssetId: "shot-costume", source: "storyboard_override" },
    });
  });

  it("bootstraps one base binding by a unique alias and is retry-idempotent", () => {
    const db = makeDb();
    const first = bootstrapEpisodeCharacterBinding(db, context(), {
      scriptEpisodeId: "episode",
      characterName: " captain ",
    });
    const second = bootstrapEpisodeCharacterBinding(db, context(), {
      scriptEpisodeId: "episode",
      characterName: "Captain",
    });
    expect(first).toMatchObject({
      ok: true,
      reused: false,
      value: { characterAssetId: "hero", source: "episode_binding" },
    });
    expect(second).toMatchObject({ ok: true, reused: true });
    expect(db.select().from(episodeCharacterBindings).all()).toHaveLength(1);
  });

  it("does not overwrite an explicit episode variation during bootstrap", () => {
    const db = makeDb();
    db.insert(episodeCharacterBindings)
      .values({
        id: "binding",
        projectId: "project",
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
        boundAssetKind: "derived_asset",
        boundAssetId: "episode-costume",
      })
      .run();
    const result = bootstrapEpisodeCharacterBinding(db, context(), {
      scriptEpisodeId: "episode",
      characterAssetId: "hero",
    });
    expect(result).toMatchObject({
      ok: true,
      reused: true,
      value: { effectiveAssetId: "episode-costume", source: "episode_binding" },
    });
    expect(db.select().from(episodeCharacterBindings).get()?.boundAssetId).toBe("episode-costume");
  });

  it("fails closed when the effective asset has no image", () => {
    expect(
      resolveEffectiveCharacterBinding(makeDb(), context(), {
        scriptEpisodeId: "episode",
        characterAssetId: "missing-image",
      }),
    ).toMatchObject({ ok: false, code: "reference_unavailable", retryable: false });
  });

  it("rejects a corrupt episode binding whose derived target belongs to another base", () => {
    const db = makeDb();
    db.insert(episodeCharacterBindings)
      .values({
        id: "bad-binding",
        projectId: "project",
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
        boundAssetKind: "derived_asset",
        boundAssetId: "companion-costume",
      })
      .run();
    expect(
      resolveEffectiveCharacterBinding(db, context(), {
        scriptEpisodeId: "episode",
        characterAssetId: "hero",
      }),
    ).toMatchObject({ ok: false, code: "reference_unavailable", retryable: false });
  });

  it("rejects cross-project characters and episodes", () => {
    expect(
      resolveEffectiveCharacterBinding(makeDb(), context(), {
        scriptEpisodeId: "episode",
        characterAssetId: "foreign-hero",
      }),
    ).toMatchObject({ ok: false, code: "reference_unavailable" });
    expect(
      bootstrapEpisodeCharacterBinding(makeDb(), context(), {
        scriptEpisodeId: "foreign-episode",
        characterAssetId: "hero",
      }),
    ).toMatchObject({ ok: false, code: "reference_unavailable" });
  });

  it("rejects ambiguous aliases instead of selecting the first character", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "other-captain",
        projectId: "project",
        type: "character",
        name: "Kai",
        structured: visualSpec("Kai", ["Captain"]),
        generatedImagePath: "images/kai.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(
      bootstrapEpisodeCharacterBinding(db, context(), {
        scriptEpisodeId: "episode",
        characterName: "Captain",
      }),
    ).toMatchObject({
      ok: false,
      code: "ambiguous_binding",
      details: { candidateAssetIds: ["hero", "other-captain"] },
    });
    expect(db.select().from(episodeCharacterBindings).all()).toHaveLength(0);
  });
});
