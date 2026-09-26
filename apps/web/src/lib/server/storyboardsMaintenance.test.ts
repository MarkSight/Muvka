/**
 * 分镜行维护（`storyboardsMaintenance.ts`）的补行、去重与提示词引用归口测试。
 *
 * 守护的契约：没有 id 的生成行按「集 + 场次 + order」槽位 upsert；修复流程把对象字符串提示词补成文本、
 * 合并同一槽位的重复行，并把资产链接、媒体候选与遗留的 `video_tracks.storyboardId` 指针都改指到存活行；
 * `@图N` 这类旧引用归一到 `@[asset:<id>]`，第二遍不再改动。
 * 回归来源：docs/fixlog/20260623-分镜提示词引用格式归口.md。
 */
import { join } from "node:path";
import {
  createDb,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { repairStoryboardRows, upsertStoryboardRowBySlot } from "./storyboardsMaintenance";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedEpisode(db: ReturnType<typeof makeDb>) {
  db.insert(users)
    .values({
      id: "usr_1",
      name: "User",
      passwordHash: "hash",
      locale: "en",
      createdAt: 1,
    })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "Project",
      intro: "",
      projectType: "comic_drama",
      artStyle: "",
      genre: "",
      episodeCount: 1,
      episodeDurationSec: 60,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "EP1",
      content: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("storyboard row maintenance", () => {
  it("upserts generated rows by episode scene and order when no id is supplied", () => {
    const db = makeDb();
    seedEpisode(db);

    const first = upsertStoryboardRowBySlot(db, {
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      trackId: null,
      visualPrompt: "旧提示词",
      videoDesc: { visual: "旧提示词" },
      relatedAssetIds: [],
      subtitle: "",
      timestamp: 10,
    });
    const second = upsertStoryboardRowBySlot(db, {
      projectId: "prj_1",
      scriptEpisodeId: "sep_1",
      episode: 1,
      sceneNo: 1,
      order: 0,
      durationSec: 5,
      trackId: null,
      visualPrompt: "新提示词",
      videoDesc: { visual: "新提示词" },
      relatedAssetIds: [],
      subtitle: "新台词",
      timestamp: 20,
    });

    const rows = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "sep_1"))
      .all();
    expect(second.id).toBe(first.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: first.id,
      durationSec: 5,
      visualPrompt: "新提示词",
      subtitle: "新台词",
      createdAt: 10,
      updatedAt: 20,
    });
  });

  it("repairs object-string prompts and removes duplicate storyboard slots", () => {
    const db = makeDb();
    seedEpisode(db);
    db.insert(storyboards)
      .values([
        {
          id: "sb_old",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 1,
          order: 0,
          durationSec: 3,
          visualPrompt: "旧提示词",
          videoDesc: { visual: "旧提示词" },
          relatedAssetIds: [],
          createdAt: 10,
          updatedAt: 10,
        },
        {
          id: "sb_new",
          projectId: "prj_1",
          scriptEpisodeId: "sep_1",
          episode: 1,
          sceneNo: 1,
          order: 0,
          durationSec: 5,
          visualPrompt: "[object Object]",
          videoDesc: { visual: "新提示词", characterAction: "新动作" },
          relatedAssetIds: [],
          createdAt: 20,
          updatedAt: 20,
        },
      ])
      .run();
    db.insert(storyboardAssets)
      .values({
        id: "sba_old",
        projectId: "prj_1",
        storyboardId: "sb_old",
        assetId: "ast_old",
        assetKind: "asset",
        order: 0,
      })
      .run();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        storyboardId: "sb_old",
        order: 0,
        prompt: "",
        durationSec: 3,
        state: "idle",
        createdAt: 10,
        updatedAt: 10,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: "vts_old",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        storyboardId: "sb_old",
        order: 0,
      })
      .run();
    db.insert(videoTrackReferences)
      .values({
        id: "vtr_old",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        sourceKind: "storyboard_image",
        sourceId: "sb_old",
        role: "first_frame",
        order: 0,
      })
      .run();
    db.insert(mediaCandidates)
      .values([
        {
          id: "mcd_old",
          projectId: "prj_1",
          targetKind: "storyboard",
          targetId: "sb_old",
          mediaKind: "image",
          filePath: "storage/images/recovered-old.png",
          state: "succeeded",
          selected: true,
          createdAt: 30,
          selectedAt: 30,
        },
        {
          id: "mcd_new",
          projectId: "prj_1",
          targetKind: "storyboard",
          targetId: "sb_new",
          mediaKind: "image",
          filePath: "storage/images/newer-selection.png",
          state: "succeeded",
          selected: true,
          createdAt: 40,
          selectedAt: 40,
        },
      ])
      .run();

    const result = repairStoryboardRows(db);

    expect(result).toEqual({
      repairedPrompts: 1,
      removedDuplicates: 1,
      canonicalizedReferences: 0,
    });
    const rows = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "sep_1"))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "sb_new",
      visualPrompt: "新提示词",
      imagePath: "storage/images/newer-selection.png",
      needsImageGeneration: false,
    });
    // 遗留的 video_tracks.storyboardId 指针必须改指到存活的那行，不能悬在已删除的重复行上。
    expect(db.select({ storyboardId: videoTracks.storyboardId }).from(videoTracks).all()).toEqual([
      { storyboardId: "sb_new" },
    ]);
    expect(
      db.select().from(storyboardAssets).where(eq(storyboardAssets.storyboardId, "sb_old")).all(),
    ).toEqual([]);
    expect(
      db
        .select({
          id: mediaCandidates.id,
          targetId: mediaCandidates.targetId,
          selected: mediaCandidates.selected,
        })
        .from(mediaCandidates)
        .where(eq(mediaCandidates.targetKind, "storyboard"))
        .all(),
    ).toEqual([
      { id: "mcd_old", targetId: "sb_new", selected: false },
      { id: "mcd_new", targetId: "sb_new", selected: true },
    ]);
    expect(
      db
        .select()
        .from(videoTrackStoryboards)
        .where(
          and(
            eq(videoTrackStoryboards.storyboardId, "sb_old"),
            eq(videoTrackStoryboards.projectId, "prj_1"),
          ),
        )
        .all(),
    ).toEqual([]);
    expect(
      db
        .select()
        .from(videoTrackReferences)
        .where(
          and(
            eq(videoTrackReferences.sourceId, "sb_old"),
            eq(videoTrackReferences.projectId, "prj_1"),
          ),
        )
        .all(),
    ).toEqual([]);
  });

  it("regression: 旧分镜提示词的 @图N 与自损标签迁移为规范 @[asset:ID]（20260623-分镜提示词引用格式归口）", () => {
    const db = makeDb();
    seedEpisode(db);
    // Exactly the corrupted shape found in the live DB: @图N positional tokens,
    // the self-corrupted "@图1 为@图1角色" label, and a leading 参考图 scaffold.
    const legacy = [
      "参考图：@图1、@图2",
      "画面事实：王大锤坐起；关联对象：@图1、@图2",
      "@图1 为@图1角色 @图2 为@图2场景,",
      "",
      "【画面】@图2 内 @图1 从俯卧坐起",
    ].join("\n");
    db.insert(storyboards)
      .values({
        id: "sb_legacy",
        projectId: "prj_1",
        scriptEpisodeId: "sep_1",
        episode: 1,
        sceneNo: 0,
        order: 0,
        visualPrompt: legacy,
        videoDesc: { visual: "王大锤坐起" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardAssets)
      .values([
        {
          id: "sba_1",
          projectId: "prj_1",
          storyboardId: "sb_legacy",
          assetId: "dst_bag",
          assetKind: "derived_asset",
          order: 0,
        },
        {
          id: "sba_2",
          projectId: "prj_1",
          storyboardId: "sb_legacy",
          assetId: "ast_scene",
          assetKind: "asset",
          order: 1,
        },
      ])
      .run();

    const result = repairStoryboardRows(db);
    expect(result.canonicalizedReferences).toBe(1);

    const saved = db.select().from(storyboards).get()?.visualPrompt ?? "";
    expect(saved).not.toMatch(/@图\d/);
    expect(saved).not.toContain("为@");
    expect(saved).toContain("@[asset:dst_bag]");
    expect(saved).toContain("@[asset:ast_scene]");
    // 正文与脚手架里的引用都归一到有序列链接。
    expect(saved).toContain("参考图：@[asset:dst_bag]、@[asset:ast_scene]");

    // 幂等：第二遍不产生任何改动。
    expect(repairStoryboardRows(db).canonicalizedReferences).toBe(0);
  });
});
