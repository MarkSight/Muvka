/**
 * 存量资产引用名称 token 一次性迁移：`@[asset:名称]` 改写为 `@[asset:id]`。
 *
 * 守护：只改「名称恰好唯一确定一个本项目资产」的 token；同名歧义与未知名称原样保留；
 * 只动 token（其余字符逐字节不变）、不动 `updatedAt`；其他项目不受影响；第二遍零改写。
 */
import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTracks,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { migrateAssetMentionIds } from "./assetMentionMigration";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  return db;
}

const UPDATED = 777;

function seed(db: ReturnType<typeof makeDb>) {
  const asset = (id: string, projectId: string, name: string, extra: object = {}) =>
    db
      .insert(assets)
      .values({
        id,
        projectId,
        type: "character",
        name,
        createdAt: 1,
        updatedAt: UPDATED,
        ...extra,
      })
      .run();
  asset("ast_mia", "prj_1", "Mia", {
    prompt: "Mia 站在 @[asset:Cafe A] 前，@[asset:Nobody] 在远处",
  });
  asset("ast_cafe_a", "prj_1", "Cafe A");
  asset("ast_dup_1", "prj_1", "Dup", { description: "@[asset:Mia] 与 @[asset:ast_mia]" });
  db.insert(assets)
    .values({
      id: "ast_dup_2",
      projectId: "prj_1",
      type: "prop",
      name: "Dup",
      createdAt: 1,
      updatedAt: UPDATED,
    })
    .run();
  asset("ast_other", "prj_2", "Mia", { prompt: "@[asset:Mia]" });
  db.insert(derivedAssets)
    .values({
      id: "drv_1",
      projectId: "prj_1",
      baseAssetId: "ast_mia",
      kind: "pose",
      name: "Mia 侧面",
      prompt: "@[asset:Mia] 的侧面",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      order: 1,
      visualPrompt: "镜头里 @[asset:Dup] 和 @[asset:Mia]",
      videoDesc: { action: "@[asset:Mia] 走过", note: "没有引用" },
      createdAt: 1,
      updatedAt: UPDATED,
    })
    .run();
  db.insert(storyboardAssets)
    .values({
      id: "sba_1",
      projectId: "prj_1",
      storyboardId: "sb_1",
      assetId: "ast_dup_2",
      assetKind: "asset",
    })
    .run();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "prj_1",
      order: 1,
      prompt: "@[asset:Dup] 入画",
      createdAt: 1,
      updatedAt: UPDATED,
    })
    .run();
  db.insert(videoTrackReferences)
    .values({
      id: "vtr_1",
      projectId: "prj_1",
      videoTrackId: "trk_1",
      sourceKind: "asset",
      sourceId: "ast_dup_1",
    })
    .run();
  db.insert(scriptWorkspaces)
    .values({
      id: "sw_1",
      projectId: "prj_1",
      kind: "outline",
      content: "大纲 @[asset:Mia]",
      updatedAt: UPDATED,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      content: "第一集 @[asset:Cafe A] @[asset:Mia]",
      createdAt: 1,
      updatedAt: UPDATED,
    })
    .run();
  db.insert(episodeProductionWorkspaces)
    .values({
      id: "epw_1",
      projectId: "prj_1",
      scriptEpisodeId: "ep_1",
      kind: "infinite_canvas",
      content: "画布 @[asset:Mia]",
      updatedAt: UPDATED,
    })
    .run();
}

describe("migrateAssetMentionIds", () => {
  it("唯一名称改写为 id，歧义与未知保留；分镜与视频轨优先落到已关联的资产", () => {
    const db = makeDb();
    seed(db);

    const report = migrateAssetMentionIds(db);

    const mia = db.select().from(assets).where(eq(assets.id, "ast_mia")).get();
    expect(mia?.prompt).toBe("Mia 站在 @[asset:ast_cafe_a] 前，@[asset:Nobody] 在远处");
    const dup = db.select().from(assets).where(eq(assets.id, "ast_dup_1")).get();
    expect(dup?.description).toBe("@[asset:ast_mia] 与 @[asset:ast_mia]");
    expect(db.select().from(derivedAssets).get()?.prompt).toBe("@[asset:ast_mia] 的侧面");
    const board = db.select().from(storyboards).get();
    expect(board?.visualPrompt).toBe("镜头里 @[asset:ast_dup_2] 和 @[asset:ast_mia]");
    expect(board?.videoDesc).toEqual({ action: "@[asset:ast_mia] 走过", note: "没有引用" });
    expect(db.select().from(videoTracks).get()?.prompt).toBe("@[asset:ast_dup_1] 入画");
    expect(db.select().from(scriptWorkspaces).get()?.content).toBe("大纲 @[asset:ast_mia]");
    expect(db.select().from(scriptEpisodes).get()?.content).toBe(
      "第一集 @[asset:ast_cafe_a] @[asset:ast_mia]",
    );
    expect(db.select().from(episodeProductionWorkspaces).get()?.content).toBe(
      "画布 @[asset:ast_mia]",
    );
    expect(report.projectsScanned).toBe(2);
    expect(report.fieldsRewritten).toBeGreaterThan(0);
    expect(report.tokensRewritten).toBeGreaterThan(report.fieldsRewritten - 1);
    expect(report.unresolved).toBe(1);
  });

  it("没有 preferred 且同名歧义的 token 原样保留并计入 ambiguous", () => {
    const db = makeDb();
    seed(db);
    db.update(assets).set({ prompt: "@[asset:Dup] 在场" }).where(eq(assets.id, "ast_mia")).run();

    const report = migrateAssetMentionIds(db);

    expect(db.select().from(assets).where(eq(assets.id, "ast_mia")).get()?.prompt).toBe(
      "@[asset:Dup] 在场",
    );
    expect(report.ambiguous).toBe(1);
  });

  it("保留 updatedAt，只动 token；其他项目的同名资产不受影响", () => {
    const db = makeDb();
    seed(db);

    migrateAssetMentionIds(db);

    for (const row of db.select().from(assets).all()) expect(row.updatedAt).toBe(UPDATED);
    expect(db.select().from(storyboards).get()?.updatedAt).toBe(UPDATED);
    expect(db.select().from(videoTracks).get()?.updatedAt).toBe(UPDATED);
    expect(db.select().from(scriptEpisodes).get()?.updatedAt).toBe(UPDATED);
    expect(db.select().from(assets).where(eq(assets.id, "ast_other")).get()?.prompt).toBe(
      "@[asset:ast_other]",
    );
  });

  it("幂等：第二遍零改写", () => {
    const db = makeDb();
    seed(db);
    migrateAssetMentionIds(db);

    const second = migrateAssetMentionIds(db);

    expect(second.fieldsRewritten).toBe(0);
    expect(second.tokensRewritten).toBe(0);
  });

  it("没有任何 token 的库：只扫描、不写", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_x",
        projectId: "prj_1",
        type: "prop",
        name: "X",
        createdAt: 1,
        updatedAt: 5,
      })
      .run();
    expect(migrateAssetMentionIds(db)).toEqual({
      projectsScanned: 2,
      fieldsRewritten: 0,
      tokensRewritten: 0,
      unresolved: 0,
      ambiguous: 0,
    });
  });
});
