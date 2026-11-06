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
} from "@muvka/db";
import {
  AssetVisualSpecSchema,
  LIGHTING_PRESETS,
  type LightingSpec,
  type ViewAngleSpec,
  readAssetVisualSpec,
} from "@muvka/shared";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  confirmCharacterSheet,
  createAsset,
  deleteAssets,
  deriveAsset,
  deriveThreeViewPoses,
  deriveViewPose,
  enrichAssetVisualSpec,
  linkEpisodeAsset,
  mergeAssetVisualSpec,
  promoteDerivedAsset,
  readCharacterSheetStatus,
  resetCharacterSheetConfirmation,
  setSceneLightingBaseline,
  updateAsset,
  updateDerivedAsset,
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

function visualSpec(kind: "character" | "scene" | "prop", fields: Record<string, unknown> = {}) {
  return AssetVisualSpecSchema.parse({ version: 1, kind, canonicalName: "未命名", ...fields });
}

function sourceRef(contentHash: string, sourceId = "ep-1") {
  return { sourceType: "script" as const, sourceId, contentHash, episodeNumber: 1 };
}

/** 内容哈希要 sha256 形状（64 位十六进制），取值只需互不相同。 */
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

function assetRow(db: ReturnType<typeof makeDb>, id: string) {
  return db.select().from(assets).where(eq(assets.id, id)).get();
}

/** 取 `structured` 里除 `visualSpec` 之外的全部内容，用来验证合并不动未知键。 */
function structuredWithoutVisualSpec(structured: Record<string, unknown> | null | undefined) {
  const { visualSpec: _visualSpec, ...rest } = structured ?? {};
  return rest;
}

describe("asset visual enrichment", () => {
  it("enriches once and replays the same source hash without churn", () => {
    const db = makeDb();
    const input = {
      type: "character" as const,
      visualSpec: visualSpec("character", {
        canonicalName: "林砚",
        aliases: ["阿砚", "Lin Yan"],
        immutableTraits: ["右眼下泪痣"],
        face: "窄脸",
      }),
      sourceRefs: [sourceRef(HASH_A)],
      scriptEpisodeIds: ["sep_prj_1"],
    };

    const first = enrichAssetVisualSpec(db, context(), input);
    expect(first).toMatchObject({ ok: true, value: { created: true, changed: false } });
    if (!first.ok) throw new Error("first enrichment must succeed");
    const assetId = first.value.assetId;
    const rowsAfterFirst = db.select().from(assets).all();
    expect(rowsAfterFirst).toHaveLength(1);
    expect(rowsAfterFirst[0]).toMatchObject({
      id: assetId,
      name: "林砚",
      structured: {
        visualSpec: {
          canonicalName: "林砚",
          aliases: ["Lin Yan", "阿砚"],
          sourceRefs: [{ sourceId: "ep-1", contentHash: HASH_A }],
        },
      },
    });

    const second = enrichAssetVisualSpec(db, context(), input);
    expect(second).toMatchObject({
      ok: true,
      reused: true,
      value: {
        assetId,
        created: false,
        changed: false,
        appliedFields: [],
        appliedSourceHashes: [],
        linkedEpisodeIds: ["sep_prj_1"],
      },
    });
    expect(db.select().from(assets).all()).toEqual(rowsAfterFirst);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(1);
  });

  it("keeps locked fields, the authored prompt and the selected image", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      prompt: "用户手写的身份提示词",
      referenceImagePath: "reference://lin.png",
      generatedImagePath: "local://lin.png",
      visualSpec: visualSpec("character", {
        canonicalName: "林砚",
        aliases: ["阿砚"],
        lockedFields: ["canonicalName", "aliases", "face"],
        face: "窄脸、右眼下泪痣",
      }),
    });

    const result = enrichAssetVisualSpec(db, context(), {
      type: "character",
      assetId: "ast_lin",
      visualSpec: visualSpec("character", {
        canonicalName: "林砚",
        aliases: ["小砚"],
        lockedFields: ["silhouette"],
        face: "圆脸",
        silhouette: "瘦高，长风衣",
      }),
      sourceRefs: [sourceRef(HASH_B)],
      prompt: "模型生成的提示词",
      description: "来自第一集剧本",
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        created: false,
        changed: true,
        appliedFields: ["silhouette", "sourceRefs"],
        skippedFields: ["canonicalName", "face", "aliases", "lockedFields"],
      },
    });
    expect(assetRow(db, "ast_lin")).toMatchObject({
      prompt: "用户手写的身份提示词",
      referenceImagePath: "reference://lin.png",
      generatedImagePath: "local://lin.png",
      description: "来自第一集剧本",
      structured: {
        visualSpec: {
          canonicalName: "林砚",
          aliases: ["阿砚"],
          face: "窄脸、右眼下泪痣",
          silhouette: "瘦高，长风衣",
          lockedFields: ["canonicalName", "aliases", "face"],
        },
      },
    });
    expect(db.select().from(assets).all()).toHaveLength(1);
  });

  it("merges an alias arrival into the asset that already owns the name", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["阿砚"] }),
    });

    const result = enrichAssetVisualSpec(db, context(), {
      type: "character",
      visualSpec: visualSpec("character", { canonicalName: "阿砚", silhouette: "瘦高" }),
      sourceRefs: [sourceRef(HASH_A)],
    });

    expect(result).toMatchObject({
      ok: true,
      reused: false,
      value: { created: false, changed: true, appliedFields: ["silhouette", "sourceRefs"] },
    });
    expect(db.select().from(assets).all()).toHaveLength(1);
    expect(assetRow(db, "ast_lin")?.structured).toMatchObject({
      visualSpec: { canonicalName: "林砚", silhouette: "瘦高" },
    });
  });

  it("preserves unknown structured keys while merging facts", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      structured: { customPluginState: { keep: true }, note: "手写备注" },
    });

    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "character",
        assetId: "ast_lin",
        visualSpec: visualSpec("character", {
          canonicalName: "林砚",
          immutableTraits: ["右眼下泪痣"],
        }),
        sourceRefs: [sourceRef(HASH_A)],
      }),
    ).toMatchObject({ ok: true });

    expect(assetRow(db, "ast_lin")?.structured).toMatchObject({
      provenance: "imported",
      customPluginState: { keep: true },
      note: "手写备注",
      visualSpec: { kind: "character", canonicalName: "林砚", immutableTraits: ["右眼下泪痣"] },
    });
  });

  it("stores a validated visual spec on create and rejects a type mismatch", () => {
    const db = makeDb();
    expect(
      createAsset(db, context(), {
        id: "ast_lin",
        type: "character",
        name: "林砚",
        structured: { customPluginState: { keep: true } },
        visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["阿砚"] }),
      }),
    ).toMatchObject({
      ok: true,
      value: {
        structured: {
          provenance: "imported",
          customPluginState: { keep: true },
          visualSpec: { kind: "character", canonicalName: "林砚", aliases: ["阿砚"] },
        },
      },
    });
    expect(
      createAsset(db, context(), {
        id: "ast_bad",
        type: "scene",
        name: "站台",
        visualSpec: visualSpec("character", { canonicalName: "林砚" }),
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(db.select().from(assets).all()).toHaveLength(1);
  });

  it("requires at least one source reference", () => {
    const db = makeDb();
    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "character",
        visualSpec: visualSpec("character"),
        sourceRefs: [],
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(db.select().from(assets).all()).toHaveLength(0);
  });

  it("fails an ambiguous alias without writing anything", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_a",
      type: "character",
      name: "林砚",
      visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["队长"] }),
    });
    createAsset(db, context(), {
      id: "ast_b",
      type: "character",
      name: "乔安",
      visualSpec: visualSpec("character", { canonicalName: "乔安", aliases: ["队长"] }),
    });
    const before = db.select().from(assets).all();

    const result = enrichAssetVisualSpec(db, context(), {
      type: "character",
      visualSpec: visualSpec("character", { canonicalName: "队长", silhouette: "瘦高" }),
      sourceRefs: [sourceRef(HASH_A)],
    });

    expect(result).toMatchObject({ ok: false, code: "ambiguous_identity" });
    if (result.ok) throw new Error("ambiguous identity must fail");
    expect(result.details).toEqual({ candidateAssetIds: ["ast_a", "ast_b"] });
    expect(db.select().from(assets).all()).toEqual(before);
  });

  it("fails when a payload name already identifies another asset", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      visualSpec: visualSpec("character", { canonicalName: "林砚" }),
    });
    createAsset(db, context(), {
      id: "ast_qiao",
      type: "character",
      name: "乔安",
      visualSpec: visualSpec("character", { canonicalName: "乔安" }),
    });
    const before = db.select().from(assets).all();

    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "character",
        assetId: "ast_lin",
        visualSpec: visualSpec("character", { canonicalName: "乔安" }),
        sourceRefs: [sourceRef(HASH_A)],
      }),
    ).toMatchObject({ ok: false, code: "identity_conflict" });
    expect(db.select().from(assets).all()).toEqual(before);
  });

  it("refuses a payload whose kind conflicts with the target asset type", () => {
    const db = makeDb();
    createAsset(db, context(), { id: "ast_lin", type: "character", name: "林砚" });
    const before = db.select().from(assets).all();

    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "scene",
        assetId: "ast_lin",
        visualSpec: visualSpec("scene", { canonicalName: "旧火车站·白昼" }),
        sourceRefs: [sourceRef(HASH_A)],
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(assets).all()).toEqual(before);
  });

  it("refuses to rewrite an unreadable stored specification", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_future",
      type: "character",
      name: "林砚",
      structured: { visualSpec: { version: 2, opaque: true }, custom: 1 },
    });
    const before = db.select().from(assets).all();

    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "character",
        assetId: "ast_future",
        visualSpec: visualSpec("character", { canonicalName: "林砚" }),
        sourceRefs: [sourceRef(HASH_A)],
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
    expect(db.select().from(assets).all()).toEqual(before);
  });

  it("rolls back the asset it just created when an episode reference is foreign", () => {
    const db = makeDb();
    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "scene",
        visualSpec: visualSpec("scene", { canonicalName: "旧火车站·白昼" }),
        sourceRefs: [sourceRef(HASH_A)],
        scriptEpisodeIds: ["sep_prj_2"],
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(assets).all()).toHaveLength(0);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(0);
  });

  it("rejects an asset id from another project without creating a local copy", () => {
    const db = makeDb();
    createAsset(db, context("prj_2"), {
      id: "ast_foreign",
      type: "character",
      name: "林砚",
      visualSpec: visualSpec("character", { canonicalName: "林砚" }),
    });

    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "character",
        assetId: "ast_foreign",
        visualSpec: visualSpec("character", { canonicalName: "林砚" }),
        sourceRefs: [sourceRef(HASH_A)],
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(db.select().from(assets).where(eq(assets.projectId, "prj_1")).all()).toHaveLength(0);
    expect(db.select().from(assets).where(eq(assets.projectId, "prj_2")).all()).toHaveLength(1);
  });

  it("replays a semantically identical payload without a single write", () => {
    const db = makeDb();
    const first = enrichAssetVisualSpec(db, context(), {
      type: "character",
      visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["阿砚"] }),
      sourceRefs: [sourceRef(HASH_A), sourceRef(HASH_B, "ep-2")],
      scriptEpisodeIds: ["sep_prj_1"],
    });
    expect(first).toMatchObject({ ok: true, value: { created: true } });
    if (!first.ok) throw new Error("first enrichment must succeed");
    const assetId = first.value.assetId;
    const rowsAfterFirst = db.select().from(assets).all();
    const joinsAfterFirst = db.select().from(scriptEpisodeAssets).all();
    const updatedAtAfterFirst = rowsAfterFirst[0]?.updatedAt;
    expect(joinsAfterFirst).toHaveLength(1);

    // 语义相同的新载荷：引用顺序颠倒且重复、剧集 id 重复；
    // 只有确定性合并才能在这种情况下保持零写入。
    const replay = enrichAssetVisualSpec(db, context(), {
      type: "character",
      visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["阿砚"] }),
      sourceRefs: [sourceRef(HASH_B, "ep-2"), sourceRef(HASH_A), sourceRef(HASH_A)],
      scriptEpisodeIds: ["sep_prj_1", "sep_prj_1"],
    });

    expect(replay).toMatchObject({
      ok: true,
      reused: true,
      value: {
        assetId,
        created: false,
        changed: false,
        appliedFields: [],
        appliedSourceHashes: [],
        linkedEpisodeIds: ["sep_prj_1"],
      },
    });
    expect(db.select().from(assets).all()).toEqual(rowsAfterFirst);
    expect(assetRow(db, assetId)?.updatedAt).toBe(updatedAtAfterFirst);
    // 关联行不重复也不重写：还是同一行、同一个时间戳。
    expect(db.select().from(scriptEpisodeAssets).all()).toEqual(joinsAfterFirst);
  });

  it("keeps a locked field empty when the payload is the only value available", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      visualSpec: visualSpec("character", {
        canonicalName: "林砚",
        lockedFields: ["silhouette", "face"],
      }),
    });

    const result = enrichAssetVisualSpec(db, context(), {
      type: "character",
      assetId: "ast_lin",
      visualSpec: visualSpec("character", {
        canonicalName: "林砚",
        silhouette: "瘦高，长风衣",
        face: "窄脸",
        bodyProportions: "七头身",
      }),
      sourceRefs: [sourceRef(HASH_A)],
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        appliedFields: ["bodyProportions", "sourceRefs"],
        skippedFields: ["canonicalName", "silhouette", "face"],
      },
    });
    const read = readAssetVisualSpec(assetRow(db, "ast_lin")?.structured);
    if (read.status !== "available") throw new Error("visual spec must stay readable");
    expect(read.value).toMatchObject({ bodyProportions: "七头身" });
    expect(read.value.kind === "character" ? read.value.silhouette : "unset").toBeUndefined();
    expect(read.value.kind === "character" ? read.value.face : "unset").toBeUndefined();
  });

  it("rolls back a partial merge when a later episode reference is foreign", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      structured: { customPluginState: { keep: true } },
      visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["阿砚"] }),
    });
    const before = assetRow(db, "ast_lin");

    const result = enrichAssetVisualSpec(db, context(), {
      type: "character",
      assetId: "ast_lin",
      visualSpec: visualSpec("character", {
        canonicalName: "林砚",
        aliases: ["小砚"],
        silhouette: "瘦高",
      }),
      sourceRefs: [sourceRef(HASH_A)],
      // 排序排在外来 id 之前：本地关联会先写成功，回滚时必须与合并后的 spec 一起撤掉。
      scriptEpisodeIds: ["sep_prj_2", "sep_prj_1"],
    });

    expect(result).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(assetRow(db, "ast_lin")).toEqual(before);
    expect(db.select().from(scriptEpisodeAssets).all()).toHaveLength(0);
  });

  it("keeps unknown structured keys byte-identical while merging facts", () => {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_lin",
      type: "character",
      name: "林砚",
      structured: { customPluginState: { keep: true, nested: [1, 2, 3] }, note: "手写备注" },
    });
    const before = assetRow(db, "ast_lin");
    const unknownBefore = structuredWithoutVisualSpec(before?.structured);

    expect(
      enrichAssetVisualSpec(db, context(), {
        type: "character",
        assetId: "ast_lin",
        visualSpec: visualSpec("character", { canonicalName: "林砚", face: "窄脸" }),
        sourceRefs: [sourceRef(HASH_A)],
      }),
    ).toMatchObject({ ok: true, value: { changed: true } });

    const after = assetRow(db, "ast_lin");
    expect(structuredWithoutVisualSpec(after?.structured)).toEqual(unknownBefore);
    expect(Object.keys(after?.structured ?? {})).toEqual(
      expect.arrayContaining(Object.keys(before?.structured ?? {})),
    );
  });

  it("does not resolve an identity that only exists in another project", () => {
    const db = makeDb();
    createAsset(db, context("prj_2"), {
      id: "ast_foreign",
      type: "character",
      name: "林砚",
      visualSpec: visualSpec("character", { canonicalName: "林砚", aliases: ["阿砚"] }),
    });
    const foreignBefore = db.select().from(assets).where(eq(assets.projectId, "prj_2")).all();

    // 「阿砚」是别的项目里的别名；在本项目它是没见过的名字，
    // 因此载荷会新建一个本项目资产，而不是合并或报错。
    const result = enrichAssetVisualSpec(db, context(), {
      type: "character",
      visualSpec: visualSpec("character", { canonicalName: "阿砚", silhouette: "瘦高" }),
      sourceRefs: [sourceRef(HASH_A)],
    });

    expect(result).toMatchObject({ ok: true, value: { created: true, changed: false } });
    const local = db.select().from(assets).where(eq(assets.projectId, "prj_1")).all();
    expect(local).toHaveLength(1);
    expect(local[0]).toMatchObject({ name: "阿砚", projectId: "prj_1" });
    expect(db.select().from(assets).where(eq(assets.projectId, "prj_2")).all()).toEqual(
      foreignBefore,
    );
  });

  it("merges scene and prop facts through the same locked-field rules", () => {
    const db = makeDb();
    const scene = enrichAssetVisualSpec(db, context(), {
      type: "scene",
      visualSpec: visualSpec("scene", {
        canonicalName: "旧火车站·白昼",
        topology: "两条平行站台",
        zones: ["站台", "候车厅"],
      }),
      sourceRefs: [sourceRef(HASH_A)],
    });
    const prop = enrichAssetVisualSpec(db, context(), {
      type: "prop",
      visualSpec: visualSpec("prop", {
        canonicalName: "黄铜钥匙",
        material: "黄铜",
        ownerCharacterIds: ["林砚"],
      }),
      sourceRefs: [sourceRef(HASH_B, "ep-2")],
    });

    expect(scene).toMatchObject({ ok: true, value: { created: true } });
    expect(prop).toMatchObject({ ok: true, value: { created: true } });
    if (!scene.ok || !prop.ok) throw new Error("scene and prop enrichment must succeed");
    expect(readAssetVisualSpec(assetRow(db, scene.value.assetId)?.structured)).toMatchObject({
      status: "available",
      value: {
        kind: "scene",
        topology: "两条平行站台",
        // 按码点排序，不按插入顺序或本地化顺序。
        zones: ["候车厅", "站台"],
        sourceRefs: [{ contentHash: HASH_A }],
      },
    });
    expect(readAssetVisualSpec(assetRow(db, prop.value.assetId)?.structured)).toMatchObject({
      status: "available",
      value: { kind: "prop", material: "黄铜", ownerCharacterIds: ["林砚"] },
    });
  });

  it("merges lists deterministically and reports what locks kept", () => {
    const merged = mergeAssetVisualSpec(
      visualSpec("character", {
        canonicalName: "林砚",
        aliases: ["阿砚", "Lin Yan"],
        lockedFields: ["face"],
        face: "窄脸",
        immutableTraits: ["右眼下泪痣"],
      }),
      visualSpec("character", {
        canonicalName: "林砚",
        aliases: ["小砚", "阿砚"],
        face: "圆脸",
        immutableTraits: ["右眼下泪痣", "左眉疤"],
        negativeTraits: ["圆脸"],
      }),
      [sourceRef(HASH_C), sourceRef(HASH_A)],
    );

    expect(merged.spec).toMatchObject({
      canonicalName: "林砚",
      aliases: ["阿砚", "Lin Yan", "小砚"],
      face: "窄脸",
      immutableTraits: ["右眼下泪痣", "左眉疤"],
      negativeTraits: ["圆脸"],
    });
    expect(merged.skippedFields).toEqual(["canonicalName", "face"]);
    expect(merged.appliedFields).toEqual([
      "aliases",
      "negativeTraits",
      "immutableTraits",
      "sourceRefs",
    ]);
    expect(merged.appliedSourceHashes).toEqual([HASH_A, HASH_C]);
    expect(merged.spec.sourceRefs.map((ref) => ref.contentHash)).toEqual([HASH_A, HASH_C]);
  });

  describe("character sheet confirmation gate", () => {
    function seed(db: ReturnType<typeof makeDb>, generated: string | null = "sheet.png") {
      createAsset(db, context(), {
        id: "ast_c",
        type: "character",
        name: "Hero",
        generatedImagePath: generated,
      });
    }
    const status = (db: ReturnType<typeof makeDb>, projectId = "prj_1") =>
      readCharacterSheetStatus(db, context(projectId), "ast_c");

    it("新建角色默认未确认；确认后记录当前图，重复确认复用", () => {
      const db = makeDb();
      seed(db);
      expect(status(db)).toMatchObject({
        ok: true,
        value: { confirmed: false, imagePath: "sheet.png" },
      });
      expect(confirmCharacterSheet(db, context(), "ast_c")).toMatchObject({ ok: true });
      expect(status(db)).toMatchObject({ ok: true, value: { confirmed: true } });
      expect(db.select().from(assets).get()?.sheetConfirmedImagePath).toBe("sheet.png");
      expect(confirmCharacterSheet(db, context(), "ast_c")).toMatchObject({
        ok: true,
        reused: true,
      });
    });

    it("重新生成设定板（当前图变化）后确认自动失效，无需额外写入", () => {
      const db = makeDb();
      seed(db);
      confirmCharacterSheet(db, context(), "ast_c");
      updateAsset(db, context(), "ast_c", { generatedImagePath: "sheet2.png" });
      expect(status(db)).toMatchObject({
        ok: true,
        value: { confirmed: false, imagePath: "sheet2.png" },
      });
    });

    it("重置清空确认；没有图时不能确认；非角色与跨项目拒绝", () => {
      const db = makeDb();
      seed(db);
      confirmCharacterSheet(db, context(), "ast_c");
      expect(resetCharacterSheetConfirmation(db, context(), "ast_c")).toMatchObject({ ok: true });
      expect(status(db)).toMatchObject({ ok: true, value: { confirmed: false } });

      createAsset(db, context(), { id: "ast_empty", type: "character", name: "Empty" });
      expect(confirmCharacterSheet(db, context(), "ast_empty")).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
      createAsset(db, context(), {
        id: "ast_scene",
        type: "scene",
        name: "Room",
        generatedImagePath: "r.png",
      });
      expect(confirmCharacterSheet(db, context(), "ast_scene")).toMatchObject({
        ok: false,
        code: "invalid_input",
      });
      expect(status(db, "prj_2")).toMatchObject({ ok: false, code: "not_found" });
      expect(confirmCharacterSheet(db, context("prj_2"), "ast_c")).toMatchObject({
        ok: false,
        code: "not_found",
      });
    });
  });
});

describe("asset write boundary stores id tokens (D-610)", () => {
  function seeded() {
    const db = makeDb();
    createAsset(db, context(), { id: "ast_room", type: "scene", name: "病房" });
    createAsset(db, context(), { id: "ast_hero", type: "character", name: "林晚" });
    return db;
  }

  it("updateAsset stores the id for a unique name and surfaces leftovers in details.mentionIssues", () => {
    const db = seeded();
    const result = updateAsset(db, context(), "ast_hero", {
      prompt: "@[asset:林晚] 站在 @[asset:病房] 里，@[asset:不存在]",
      description: "@[asset:病房]",
    });
    expect(result).toMatchObject({
      ok: true,
      details: { mentionIssues: { unresolved: ["不存在"], ambiguous: [] } },
    });
    const row = db.select().from(assets).where(eq(assets.id, "ast_hero")).get();
    expect(row?.prompt).toBe("@[asset:ast_hero] 站在 @[asset:ast_room] 里，@[asset:不存在]");
    expect(row?.description).toBe("@[asset:ast_room]");
  });

  it("createAsset, deriveAsset and updateDerivedAsset canonicalize their text fields", () => {
    const db = seeded();
    const created = createAsset(db, context(), {
      id: "ast_new",
      type: "prop",
      name: "信",
      description: "给 @[asset:林晚]",
      prompt: "在 @[asset:病房]",
    });
    expect(created).toMatchObject({
      ok: true,
      value: { description: "给 @[asset:ast_hero]", prompt: "在 @[asset:ast_room]" },
    });
    const derived = deriveAsset(db, context(), {
      id: "das_1",
      baseAssetId: "ast_hero",
      kind: "costume",
      name: "病号服",
      prompt: "@[asset:林晚] 穿病号服",
    });
    expect(derived).toMatchObject({ ok: true, value: { prompt: "@[asset:ast_hero] 穿病号服" } });
    updateDerivedAsset(db, context(), "das_1", { prompt: "@[asset:病房] 里的 @[asset:林晚]" });
    expect(db.select().from(derivedAssets).where(eq(derivedAssets.id, "das_1")).get()?.prompt).toBe(
      "@[asset:ast_room] 里的 @[asset:ast_hero]",
    );
  });

  it("does not touch text that has no asset tokens", () => {
    const db = seeded();
    const result = updateAsset(db, context(), "ast_hero", { prompt: "plain 100% text" });
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty("details");
  });
});

const VIEW_RIGHT_45: ViewAngleSpec = {
  version: 1,
  azimuthDeg: 45,
  elevationDeg: 15,
  shotSize: "medium",
  lensMm: 50,
};

const SOFT_DAYLIGHT: LightingSpec = {
  version: 1,
  preset: "soft_daylight",
  ...LIGHTING_PRESETS.soft_daylight,
};

describe("deriveViewPose (D-713)", () => {
  function seed(type = "character") {
    const db = makeDb();
    createAsset(db, context(), {
      id: "ast_base",
      type,
      name: "Base",
      prompt: "银发女骑士",
      referenceImagePath: "reference://base.png",
    });
    return db;
  }

  it("creates a pose row carrying the canonical view spec and the base image as reference", () => {
    const db = seed();
    const result = deriveViewPose(db, context(), {
      baseAssetId: "ast_base",
      view: VIEW_RIGHT_45,
      name: "右前 45°",
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.reused).toBeFalsy();
    expect(result.value).toMatchObject({
      baseAssetId: "ast_base",
      kind: "pose",
      name: "右前 45°",
      referenceImagePath: "reference://base.png",
      generatedImagePath: null,
    });
    expect(JSON.parse(result.value.viewSpec ?? "null")).toEqual(VIEW_RIGHT_45);
    expect(result.changes.map((c) => c.domain)).toContain("derived_assets");
  });

  it("prefers the base generated image over the reference image", () => {
    const db = seed();
    updateAsset(db, context(), "ast_base", { generatedImagePath: "generated://base.png" });
    const result = deriveViewPose(db, context(), {
      baseAssetId: "ast_base",
      view: VIEW_RIGHT_45,
      name: "v",
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.value.referenceImagePath).toBe("generated://base.png");
  });

  it("reuses the same view without resetting an existing generated image", () => {
    const db = seed();
    const first = deriveViewPose(db, context(), {
      baseAssetId: "ast_base",
      view: VIEW_RIGHT_45,
      name: "first",
    });
    if (!first.ok) throw new Error(first.message);
    db.update(derivedAssets)
      .set({ generatedImagePath: "generated://pose.png", generationState: "ready" })
      .where(eq(derivedAssets.id, first.value.id))
      .run();
    // 键顺序不同、值相同的视角必须命中同一行（规范 JSON 比较）
    const reordered = {
      lensMm: 50,
      shotSize: "medium",
      elevationDeg: 15,
      azimuthDeg: 45,
      version: 1,
    } as ViewAngleSpec;
    const again = deriveViewPose(db, context(), {
      baseAssetId: "ast_base",
      view: reordered,
      name: "another name",
    });
    if (!again.ok) throw new Error(again.message);
    expect(again.reused).toBe(true);
    expect(again.value.id).toBe(first.value.id);
    expect(again.changes).toEqual([]);
    const rows = db.select().from(derivedAssets).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ generatedImagePath: "generated://pose.png" });
  });

  it("creates a separate row for a different view", () => {
    const db = seed();
    deriveViewPose(db, context(), { baseAssetId: "ast_base", view: VIEW_RIGHT_45, name: "a" });
    const other = deriveViewPose(db, context(), {
      baseAssetId: "ast_base",
      view: { ...VIEW_RIGHT_45, azimuthDeg: -90 },
      name: "b",
    });
    if (!other.ok) throw new Error(other.message);
    expect(other.reused).toBeFalsy();
    expect(db.select().from(derivedAssets).all()).toHaveLength(2);
  });

  it("works for scene and prop bases and rejects an unsupported type", () => {
    for (const type of ["scene", "prop"]) {
      expect(
        deriveViewPose(seed(type), context(), {
          baseAssetId: "ast_base",
          view: VIEW_RIGHT_45,
          name: "v",
        }).ok,
      ).toBe(true);
    }
    const result = deriveViewPose(seed("voice"), context(), {
      baseAssetId: "ast_base",
      view: VIEW_RIGHT_45,
      name: "v",
    });
    expect(result).toMatchObject({ ok: false, code: "invalid_relation" });
  });

  it("rejects a base asset without any image", () => {
    const db = makeDb();
    createAsset(db, context(), { id: "ast_bare", type: "character", name: "Bare" });
    expect(
      deriveViewPose(db, context(), { baseAssetId: "ast_bare", view: VIEW_RIGHT_45, name: "v" }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("rejects another project's base asset and an invalid view without writing", () => {
    const db = seed();
    expect(
      deriveViewPose(db, context("prj_2"), {
        baseAssetId: "ast_base",
        view: VIEW_RIGHT_45,
        name: "v",
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      deriveViewPose(db, context(), {
        baseAssetId: "ast_base",
        view: { ...VIEW_RIGHT_45, azimuthDeg: 40 },
        name: "v",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(db.select().from(derivedAssets).all()).toHaveLength(0);
  });

  it("accepts the expression derived kind through deriveAsset", () => {
    const db = seed();
    const result = deriveAsset(db, context(), {
      baseAssetId: "ast_base",
      kind: "expression",
      name: "smile",
    });
    expect(result).toMatchObject({ ok: true, value: { kind: "expression" } });
  });
});

describe("setSceneLightingBaseline (D-714)", () => {
  function seed(type = "scene") {
    const db = makeDb();
    createAsset(db, context(), { id: "ast_scene", type, name: "Hall" });
    return db;
  }
  const readBaseline = (db: ReturnType<typeof makeDb>) =>
    db.select().from(assets).where(eq(assets.id, "ast_scene")).get()?.lightingBaseline ?? null;

  it("sets, replays and clears the baseline", () => {
    const db = seed();
    const set = setSceneLightingBaseline(db, context(), "ast_scene", SOFT_DAYLIGHT);
    if (!set.ok) throw new Error(set.message);
    expect(set.reused).toBeFalsy();
    expect(set.changes.map((c) => c.domain)).toContain("assets");
    expect(JSON.parse(readBaseline(db) ?? "null")).toEqual(SOFT_DAYLIGHT);

    const same = setSceneLightingBaseline(db, context(), "ast_scene", { ...SOFT_DAYLIGHT });
    expect(same).toMatchObject({ ok: true, reused: true, changes: [] });

    const cleared = setSceneLightingBaseline(db, context(), "ast_scene", null);
    expect(cleared.ok).toBe(true);
    expect(readBaseline(db)).toBeNull();
    expect(setSceneLightingBaseline(db, context(), "ast_scene", null)).toMatchObject({
      ok: true,
      reused: true,
    });
  });

  it("refuses a non-scene asset with invalid_transition", () => {
    const db = seed("character");
    expect(setSceneLightingBaseline(db, context(), "ast_scene", SOFT_DAYLIGHT)).toMatchObject({
      ok: false,
      code: "invalid_transition",
    });
  });

  it("refuses other projects, unknown assets and invalid lighting", () => {
    const db = seed();
    expect(
      setSceneLightingBaseline(db, context("prj_2"), "ast_scene", SOFT_DAYLIGHT),
    ).toMatchObject({ ok: false, code: "not_found" });
    expect(
      setSceneLightingBaseline(db, context(), "ast_scene", {
        ...SOFT_DAYLIGHT,
        colorTempK: 1,
      } as unknown as LightingSpec),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(readBaseline(db)).toBeNull();
  });

  it("keeps updateAsset from writing the baseline (single writer, type level)", () => {
    const db = seed();
    // @ts-expect-error lightingBaseline 只能经 setSceneLightingBaseline 写入
    updateAsset(db, context(), "ast_scene", { lightingBaseline: "x" });
  });
});
