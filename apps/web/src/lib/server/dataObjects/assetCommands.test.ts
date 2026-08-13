import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  createAsset,
  deleteAssets,
  deriveAsset,
  deriveThreeViewPoses,
  linkEpisodeAsset,
  promoteDerivedAsset,
  updateAsset,
} from "./assetCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(scriptEpisodes)
      .values({
        id: `sep_${id}`,
        projectId: id,
        episode: 1,
        name: "EP1",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  return db;
}
const context = (projectId = "prj_1") => ({
  projectId,
  actor: "user" as const,
  source: "api" as const,
  operationId: `op_${projectId}`,
});

describe("asset commands", () => {
  it("B2.1 creates the three named pose rows from a three-view character sheet", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_three_view",
      type: "character",
      name: "Hero",
      prompt: "银发女骑士，深蓝披风，金色肩甲",
      referenceImagePath: "reference://hero.png",
      sheetKind: "three_view",
    });

    const result = deriveThreeViewPoses(db, context(), "ast_three_view");
    expect(result).toMatchObject({ ok: true });
    expect(db.select().from(derivedAssets).all()).toMatchObject([
      { baseAssetId: "ast_three_view", kind: "pose", name: "正面全身" },
      { baseAssetId: "ast_three_view", kind: "pose", name: "半身近景" },
      { baseAssetId: "ast_three_view", kind: "pose", name: "战斗姿态" },
    ]);
    expect(
      db
        .select()
        .from(derivedAssets)
        .all()
        .every(
          (row) =>
            // 迁移后不再预填本地 pose 模板，prompt 以基础资产既有 prompt 为种子。
            row.prompt === "银发女骑士，深蓝披风，金色肩甲" &&
            row.referenceImagePath === "reference://hero.png",
        ),
    ).toBe(true);
  });

  it("B2.2 rejects a character that is not marked three_view", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_single_view",
      type: "character",
      name: "Hero",
      referenceImagePath: "reference://hero.png",
      sheetKind: "single",
    });
    expect(deriveThreeViewPoses(db, context(), "ast_single_view")).toMatchObject({
      ok: false,
      code: "invalid_transition",
    });
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
  });

  it("B2.3 overwrites same-named pose rows instead of appending", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_three_view",
      type: "character",
      name: "Hero",
      prompt: "初始身份与配色",
      referenceImagePath: "reference://hero-1.png",
      sheetKind: "three_view",
    });
    deriveThreeViewPoses(db, context(), "ast_three_view");
    const firstIds = new Map(
      db
        .select({ id: derivedAssets.id, name: derivedAssets.name })
        .from(derivedAssets)
        .all()
        .map((row) => [row.name, row.id]),
    );
    updateAsset(db, context(), "ast_three_view", {
      prompt: "更新后的身份与配色",
      referenceImagePath: "reference://hero-2.png",
    });

    const result = deriveThreeViewPoses(db, context(), "ast_three_view");
    const rows = db.select().from(derivedAssets).all();
    expect(result).toMatchObject({ ok: true });
    expect(rows).toHaveLength(3);
    expect(new Map(rows.map((row) => [row.name, row.id]))).toEqual(firstIds);
    expect(rows.every((row) => row.prompt.includes("更新后的身份与配色"))).toBe(true);
    expect(rows.every((row) => row.referenceImagePath === "reference://hero-2.png")).toBe(true);
  });

  it("defaults imported provenance and marks directly created generated assets synthesized", () => {
    const db = makeDb();
    expect(
      createAsset(db, context(), { id: "ast_imported", type: "gameplay_clip", name: "Capture" }),
    ).toMatchObject({ ok: true, value: { structured: { provenance: "imported" } } });
    expect(
      createAsset(db, context(), {
        id: "ast_generated",
        type: "card_art",
        name: "Card",
        generatedImagePath: "local://card.png",
      }),
    ).toMatchObject({ ok: true, value: { structured: { provenance: "synthesized" } } });
  });

  it("reuses the same id or project-local type and name", () => {
    const db = makeDb();
    expect(
      createAsset(db, context(), { id: "ast_1", type: "character", name: "Hero" }),
    ).toMatchObject({ ok: true });
    expect(
      createAsset(db, context(), { id: "ast_other", type: "character", name: "Hero" }),
    ).toMatchObject({ ok: true, reused: true, value: { id: "ast_1" } });
    expect(db.select().from(assets).where(eq(assets.projectId, "prj_1")).all()).toHaveLength(1);
  });

  it("rejects a cross-project base asset", () => {
    const db = makeDb();
    createAsset(db, context("prj_2"), { id: "ast_foreign", type: "character", name: "Foreign" });
    expect(
      deriveAsset(db, context(), { baseAssetId: "ast_foreign", kind: "outfit", name: "Look" }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
  });

  it("derives and promotes a generated variation", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_1",
      type: "character",
      name: "Hero",
      prompt: "identity",
    });
    expect(
      deriveAsset(db, context(), {
        id: "das_1",
        baseAssetId: "ast_1",
        kind: "outfit",
        name: "Coat",
        generatedImagePath: "local://coat.png",
      }),
    ).toMatchObject({ ok: true, value: { prompt: "identity" } });
    expect(promoteDerivedAsset(db, context(), "das_1")).toMatchObject({
      ok: true,
      value: { baseAssetId: "ast_1" },
    });
    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()).toMatchObject({
      generatedImagePath: "local://coat.png",
      generationState: "succeeded",
    });
  });

  it("links an episode idempotently and rejects foreign relations", () => {
    const db = makeDb();
    createAsset(db, context(), { id: "ast_1", type: "prop", name: "Key" });
    const input = { scriptEpisodeId: "sep_prj_1", assetId: "ast_1", assetKind: "asset" as const };
    expect(linkEpisodeAsset(db, context(), input)).toMatchObject({ ok: true });
    expect(linkEpisodeAsset(db, context(), input)).toMatchObject({ ok: true, reused: true });
    expect(
      linkEpisodeAsset(db, context(), { ...input, scriptEpisodeId: "sep_prj_2" }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(1);
  });

  it("delegates deletion to the existing cascade owner", () => {
    const db = makeDb();
    createAsset(db, context(), { id: "ast_1", type: "character", name: "Hero" });
    deriveAsset(db, context(), { id: "das_1", baseAssetId: "ast_1", kind: "outfit", name: "Coat" });
    linkEpisodeAsset(db, context(), {
      scriptEpisodeId: "sep_prj_1",
      assetId: "das_1",
      assetKind: "derived_asset",
    });
    expect(deleteAssets(db, context(), ["ast_1"])).toMatchObject({ ok: true, value: { count: 1 } });
    expect(db.select().from(assets).all()).toHaveLength(0);
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(0);
  });
});
