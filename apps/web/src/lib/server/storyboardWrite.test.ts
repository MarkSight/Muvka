/**
 * 分镜表写入（`storyboardWrite.ts`）的整表刷新、定点编辑与资产链接重写测试。
 *
 * 守护的契约：`replace: true` 是整表覆盖，更短的抽取结果不得留下多余行；引用了不存在素材的整集刷新
 * 直接报错并保留原有内容（回归见 docs/fixlog/20260716-分镜整集刷新无效引用保留旧数据.md）；定点编辑只动
 * 目标行与它的关联资产，越界或无效的走位返回 `invalid_blocking` 而不是清空既有值，`{}` 才表示显式清除。
 */
import { join } from "node:path";
import {
  assets,
  createDb,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
  videoTracks,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  applyStoryboardEdit,
  shouldReplaceStoryboardSet,
  writeEpisodeStoryboardRows,
} from "./storyboardWrite";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "sep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Episode",
      structured: {},
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  return db;
}

const EP = { id: "sep_1", episode: 1 };

/** 造一批镜头行；`prefix` 进视觉提示词，便于断言是哪一轮抽取留下的。 */
function shotRows(prefix: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    sceneNo: i + 1,
    order: 0,
    visualPrompt: `${prefix}-${i + 1}`,
    videoDesc: { shotSize: "medium" as const },
  }));
}

function episodeRowCount(db: ReturnType<typeof makeDb>) {
  return db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, EP.id)).all().length;
}

describe("shouldReplaceStoryboardSet", () => {
  it("replaces on explicit replace, or an id-less freshly authored batch", () => {
    expect(shouldReplaceStoryboardSet("replace", [{ sceneNo: 1 }])).toBe(true);
    expect(shouldReplaceStoryboardSet("upsert", [{ sceneNo: 1 }, { sceneNo: 2 }])).toBe(true);
  });

  it("does NOT replace when rows carry ids (a targeted edit) or when empty", () => {
    expect(shouldReplaceStoryboardSet("upsert", [{ id: "sb_1", sceneNo: 1 }])).toBe(false);
    expect(shouldReplaceStoryboardSet("upsert", [])).toBe(false);
  });
});

describe("writeEpisodeStoryboardRows (full refresh)", () => {
  it("re-extracting a shorter table leaves NO leftover rows", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 5), { replace: true });
    expect(episodeRowCount(db)).toBe(5);

    // 第二次抽取只产出更少的镜头——旧的多余行必须被清掉。
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v2", 2), { replace: true });
    expect(episodeRowCount(db)).toBe(2);
    const prompts = db
      .select({ p: storyboards.visualPrompt })
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .all()
      .map((r) => r.p)
      .sort();
    expect(prompts).toEqual(["v2-1", "v2-2"]);
  });

  it("regression: fractional durations are rounded before persisting (2026-10-20)", () => {
    // 生成端按「总时长 ÷ 镜数」写出的 5.166666666666667 必须归一到 0.1 秒，否则会原样落库并撑破时长列。
    const db = makeDb();
    writeEpisodeStoryboardRows(
      db,
      "prj_1",
      EP,
      [{ sceneNo: 1, order: 0, durationSec: 5.166666666666667, visualPrompt: "float" }],
      { replace: true },
    );
    const row = db.select().from(storyboards).get();
    expect(row?.durationSec).toBe(5.2);

    expect(
      applyStoryboardEdit(db, "prj_1", row?.id as string, { durationSec: 5.66 }),
    ).toMatchObject({ ok: true });
    expect(
      db
        .select()
        .from(storyboards)
        .where(eq(storyboards.id, row?.id as string))
        .get()?.durationSec,
    ).toBe(5.7);
  });

  it("regression: invalid full-refresh references preserve the existing episode — 20260716", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_known",
        projectId: "prj_1",
        type: "character",
        name: "Known character",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    writeEpisodeStoryboardRows(
      db,
      "prj_1",
      EP,
      [{ sceneNo: 1, order: 0, visualPrompt: "kept", assetIds: ["ast_known"], videoDesc: {} }],
      { replace: true },
    );

    const before = {
      rows: episodeRowCount(db),
      links: db.select().from(storyboardAssets).all().length,
      tracks: db.select().from(videoTracks).where(eq(videoTracks.scriptEpisodeId, EP.id)).all()
        .length,
    };
    const result = writeEpisodeStoryboardRows(
      db,
      "prj_1",
      EP,
      [{ sceneNo: 1, order: 0, visualPrompt: "bad", assetIds: ["ast_missing"], videoDesc: {} }],
      { replace: true },
    );

    expect(result).toEqual({ error: "Invalid storyboard asset reference(s): ast_missing" });
    expect(episodeRowCount(db)).toBe(before.rows);
    expect(
      db
        .select({ prompt: storyboards.visualPrompt })
        .from(storyboards)
        .where(eq(storyboards.scriptEpisodeId, EP.id))
        .get()?.prompt,
    ).toBe("kept");
    expect(db.select().from(storyboardAssets).all().length).toBe(before.links);
    expect(
      db.select().from(videoTracks).where(eq(videoTracks.scriptEpisodeId, EP.id)).all().length,
    ).toBe(before.tracks);
  });

  it("a targeted upsert (replace=false) updates one slot without wiping siblings", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 3), { replace: true });
    writeEpisodeStoryboardRows(
      db,
      "prj_1",
      EP,
      [{ sceneNo: 1, order: 0, visualPrompt: "edited", videoDesc: {} }],
      { replace: false },
    );
    expect(episodeRowCount(db)).toBe(3);
    const scene1 = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .all()
      .find((r) => r.sceneNo === 1);
    expect(scene1?.visualPrompt).toBe("edited");
  });
});

describe("applyStoryboardEdit (single in-place edit)", () => {
  it("merges videoDesc sub-fields and updates top-level fields without touching siblings", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 2), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .all()
      .find((r) => r.sceneNo === 1);
    if (!target) throw new Error("seed row missing");

    const result = applyStoryboardEdit(db, "prj_1", target.id, {
      visualPrompt: "new prompt",
      videoDescription: "motion text",
      shotSize: "close_up",
      soundEffects: [{ text: "雨声", category: "amb.rain_thunder" as const }],
    });
    expect("error" in result).toBe(false);
    const row = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();
    expect(row?.visualPrompt).toBe("new prompt");
    const vd = row?.videoDesc as Record<string, unknown>;
    expect(vd.visual).toBe("motion text");
    expect(vd.shotSize).toBe("close_up"); // overridden
    expect(vd.soundEffects).toEqual([{ text: "雨声", category: "amb.rain_thunder" }]);
    // 相邻行不受影响
    expect(episodeRowCount(db)).toBe(2);
  });

  it("rewrites ordered asset links when associatedAssetsIds is provided", () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "A",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("v1", 1), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .get();
    if (!target) throw new Error("seed row missing");

    const result = applyStoryboardEdit(db, "prj_1", target.id, { associatedAssetsIds: ["ast_1"] });
    expect("error" in result).toBe(false);
    const links = db
      .select()
      .from(storyboardAssets)
      .where(eq(storyboardAssets.storyboardId, target.id))
      .all();
    expect(links.map((l) => l.assetId)).toEqual(["ast_1"]);
    const row = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();
    expect(row?.relatedAssetIds).toEqual(["ast_1"]);
  });

  it("returns an error for an unknown storyboard id", () => {
    const db = makeDb();
    expect(applyStoryboardEdit(db, "prj_1", "sb_missing", { visualPrompt: "x" })).toEqual({
      error: "Storyboard not found",
    });
  });

  it("persists bounded camera intensity and motion-region facts", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("camera", 1), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .get();
    if (!target) throw new Error("camera storyboard missing");

    const result = applyStoryboardEdit(db, "prj_1", target.id, {
      cameraIntensity: "high",
      motionRegions: [
        {
          id: "hero",
          label: "Hero",
          anchor: { x: 0.5, y: 0.5 },
          horizontal: 50,
          vertical: -50,
          proximity: 0,
        },
      ],
    });
    expect("error" in result).toBe(false);
    const row = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();
    expect(row?.videoDesc).toMatchObject({
      cameraIntensity: "high",
      motionRegions: [{ id: "hero", horizontal: 50, vertical: -50 }],
    });
  });

  it("rejects motion regions outside the five-region and signed-axis contract", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("camera", 1), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .get();
    if (!target) throw new Error("camera storyboard missing");
    const result = applyStoryboardEdit(db, "prj_1", target.id, {
      motionRegions: Array.from({ length: 6 }, (_, index) => ({
        id: `region-${index}`,
        label: "too many",
        anchor: { x: 0.5, y: 0.5 },
        horizontal: 0,
        vertical: 0,
        proximity: 0,
      })),
    });
    expect(result).toEqual({ error: "Invalid motion regions" });
  });

  it("D-009 合法写入: persists a well-formed blocking layout", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("blocking", 1), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .get();
    if (!target) throw new Error("seed row missing");

    const blocking = {
      version: 1,
      stage: { widthM: 10, depthM: 8 },
      actors: [{ id: "a1", assetId: null, label: "旁白者", x: 1, y: 1, facingDeg: 0 }],
      camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
    };
    const result = applyStoryboardEdit(db, "prj_1", target.id, { blocking });
    expect("error" in result).toBe(false);
    const row = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();
    expect(row?.blocking).toEqual(blocking);
  });

  it("D-009 非法拒绝: an invalid blocking payload is rejected and the stored value is left untouched", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("blocking", 1), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .get();
    if (!target) throw new Error("seed row missing");
    const before = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();

    const result = applyStoryboardEdit(db, "prj_1", target.id, {
      blocking: { version: 1, stage: { widthM: 999 } }, // 越界且缺 camera
    });
    expect(result).toEqual({ error: "invalid_blocking" });
    const after = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();
    expect(after?.blocking).toEqual(before?.blocking); // 保持原样，不被悄悄清空
  });

  it("D-009 空对象清除走位: writing {} clears a previously-set blocking layout", () => {
    const db = makeDb();
    writeEpisodeStoryboardRows(db, "prj_1", EP, shotRows("blocking", 1), { replace: true });
    const target = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, EP.id))
      .get();
    if (!target) throw new Error("seed row missing");
    const blocking = {
      version: 1,
      stage: { widthM: 10, depthM: 8 },
      actors: [],
      camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
    };
    applyStoryboardEdit(db, "prj_1", target.id, { blocking });

    const result = applyStoryboardEdit(db, "prj_1", target.id, { blocking: {} });
    expect("error" in result).toBe(false);
    const row = db.select().from(storyboards).where(eq(storyboards.id, target.id)).get();
    expect(row?.blocking).toEqual({});
  });
});
