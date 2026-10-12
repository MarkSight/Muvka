import { join } from "node:path";
/**
 * 轨 / 分镜 → 镜头音轨策略的装配与去音轨判定（D-301 / D-302 / D-307）。
 *
 * 规格：
 *   1. 分镜 `dialogue[]` 的说话人按资产名与 `visualSpec.aliases` 解析成角色资产；`characterAssetId` 为空也能解析。
 *   2. 无对白有音效 → ambient_only；都没有 → silent。
 *   3. 去模型音轨的判定只看镜头音轨模式：三种模式都去（成片人声 / 环境声 / 配乐都来自合成阶段）。
 *   4. 多分镜成组的轨：任一分镜要去音轨则整轨去；恢复入库的 `shouldStripAudio` 与首次入库同源。
 * fixture：内存库，一个项目、两个角色资产（林晚有别名「晚晚」）、三条分镜。
 */
import {
  assets,
  createDb,
  projects,
  runMigrations,
  storyboards,
  users,
  videoCandidates,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  STRIP_MODEL_AUDIO_BY_MODE,
  candidateStripsModelAudio,
  loadStoryboardAudioPlan,
  loadTrackAudioPlans,
  trackStripsModelAudio,
} from "./trackAudioPlan";

const migrationsDirectory = join(
  __dirname,
  "..",
  "..",
  "..",
  "..",
  "..",
  "packages",
  "db",
  "drizzle",
);

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "P", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_lin",
        projectId: "prj_1",
        type: "character",
        name: "林晚",
        structured: {
          visualSpec: {
            version: 1,
            kind: "character",
            canonicalName: "林晚",
            aliases: ["晚晚"],
          },
        },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_zhou",
        projectId: "prj_1",
        type: "character",
        name: "周岚",
        createdAt: 2,
        updatedAt: 2,
      },
    ])
    .run();
  const board = (id: string, order: number, videoDesc: Record<string, unknown>) => ({
    id,
    projectId: "prj_1",
    order,
    videoDesc,
    createdAt: 1,
    updatedAt: 1,
  });
  db.insert(storyboards)
    .values([
      board("sb_talk", 0, {
        dialogue: [
          { characterAssetId: null, speaker: "晚晚（低声）", line: "你来了", kind: "dialogue" },
          { characterAssetId: "ast_zhou", speaker: "周岚", line: "我来了", kind: "dialogue" },
        ],
      }),
      board("sb_ambient", 1, { soundEffects: [{ text: "风扇嗡鸣", category: "amb.fan_hum" }] }),
      board("sb_silent", 2, {}),
    ])
    .run();
  return db;
}

describe("loadStoryboardAudioPlan", () => {
  it("说话人按别名解析成角色资产，括注作为语气提示", () => {
    const plan = loadStoryboardAudioPlan(makeDb(), "prj_1", "sb_talk");

    expect(plan.mode).toBe("tts_driven");
    expect(plan.lines.map((l) => l.speakerAssetId)).toEqual(["ast_lin", "ast_zhou"]);
    expect(plan.lines[0]?.toneHint).toBe("低声");
  });

  it("无对白有音效是 ambient_only，都没有是 silent", () => {
    const db = makeDb();

    expect(loadStoryboardAudioPlan(db, "prj_1", "sb_ambient").mode).toBe("ambient_only");
    expect(loadStoryboardAudioPlan(db, "prj_1", "sb_silent").mode).toBe("silent");
  });
});

describe("去模型音轨判定（D-307）", () => {
  it("三种模式都去模型音轨", () => {
    expect(STRIP_MODEL_AUDIO_BY_MODE).toEqual({
      tts_driven: true,
      ambient_only: true,
      silent: true,
    });
  });

  it("多分镜成组的轨按成员分镜逐个装配，任一要去则整轨去", () => {
    const db = makeDb();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        order: 0,
        durationSec: 10,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values([
        {
          id: "m1",
          projectId: "prj_1",
          videoTrackId: "trk_1",
          storyboardId: "sb_silent",
          order: 0,
        },
        { id: "m2", projectId: "prj_1", videoTrackId: "trk_1", storyboardId: "sb_talk", order: 1 },
      ])
      .run();

    expect(loadTrackAudioPlans(db, "prj_1", "trk_1").map((p) => p.mode)).toEqual([
      "silent",
      "tts_driven",
    ]);
    expect(trackStripsModelAudio(db, "prj_1", "trk_1")).toBe(true);
  });

  it("恢复入库的判定与首次入库同源：按候选所属轨装配", () => {
    const db = makeDb();
    db.insert(videoTracks)
      .values({
        id: "trk_1",
        projectId: "prj_1",
        order: 0,
        durationSec: 5,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(videoTrackStoryboards)
      .values({
        id: "m1",
        projectId: "prj_1",
        videoTrackId: "trk_1",
        storyboardId: "sb_talk",
        order: 0,
      })
      .run();
    db.insert(videoCandidates)
      .values({ id: "cnd_1", projectId: "prj_1", trackId: "trk_1", createdAt: 1 })
      .run();
    const candidate = db.select().from(videoCandidates).get()!;

    expect(candidateStripsModelAudio(db)(candidate)).toBe(true);
  });

  it("轨没有任何成员分镜时不去音轨（没有音轨计划可依据）", () => {
    const db = makeDb();
    db.insert(videoTracks)
      .values({
        id: "trk_x",
        projectId: "prj_1",
        order: 1,
        durationSec: 5,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    expect(trackStripsModelAudio(db, "prj_1", "trk_x")).toBe(false);
  });
});
