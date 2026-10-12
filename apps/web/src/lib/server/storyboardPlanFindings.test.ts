/**
 * 分镜规划警示的库装配（D-319）：把一集已落库的分镜行装配成 `validateStoryboardPlan` 的输入，现算现读。
 *
 * 为什么现算不落库：警示是分镜的派生只读结论（D-322 最小形态），存下来只会过期；写库路径与制作页
 * 读取路径都调这一个函数，口径不会分叉。
 * 规格：
 *   1. 台词放不下（7 句 / 5 s）→ `dialogue_overflow`；画内说话人没挂首帧参考 → `speaker_not_referenced`。
 *   2. `video_desc` 缺 `shotSize` / `cameraMovement` 键 → `schema_incomplete`（读原始 JSON，不经默认值）。
 *   3. 分集剧本字数相对单集时长过密 → `script_density`。
 *   4. 只读：调用前后分镜行不变；别的集的分镜不参与。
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
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import { collectStoryboardPlanFindings } from "./storyboardPlanFindings";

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

function seed() {
  const db = createDb(":memory:");
  runMigrations(db, migrationsDirectory);
  db.insert(users)
    .values({ id: "usr_1", name: "U", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({
      id: "prj_1",
      userId: "usr_1",
      name: "P",
      episodeDurationSec: 30,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values([
      {
        id: "ep_1",
        projectId: "prj_1",
        episode: 1,
        content: "字".repeat(1800),
        createdAt: 1,
        updatedAt: 1,
      },
      { id: "ep_2", projectId: "prj_1", episode: 2, content: "短", createdAt: 1, updatedAt: 1 },
    ])
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_lin",
        projectId: "prj_1",
        type: "character",
        name: "林晚",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_su",
        projectId: "prj_1",
        type: "character",
        name: "苏澄",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  const lines = Array.from({ length: 7 }, (_v, i) => ({
    characterAssetId: i % 2 === 0 ? "ast_lin" : "ast_su",
    speaker: i % 2 === 0 ? "林晚" : "苏澄",
    line: "这是一句相当长的台词用来占满镜头时间",
    kind: "dialogue",
  }));
  db.insert(storyboards)
    .values([
      {
        id: "sb_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        order: 0,
        sceneNo: 1,
        durationSec: 5,
        videoDesc: { visual: "两人对话", characterAction: "交替发言", dialogue: lines },
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "sb_other",
        projectId: "prj_1",
        scriptEpisodeId: "ep_2",
        order: 0,
        sceneNo: 1,
        durationSec: 5,
        videoDesc: { visual: "x", shotSize: "medium", cameraMovement: "static" },
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    .run();
  // 首帧参考里只挂了林晚，苏澄没挂。
  db.insert(storyboardAssets)
    .values({
      id: "join_1",
      projectId: "prj_1",
      storyboardId: "sb_1",
      assetId: "ast_lin",
      assetKind: "asset",
      order: 0,
    })
    .run();
  return db;
}

describe("collectStoryboardPlanFindings", () => {
  it("台词放不下、说话人没挂参考、缺字段、剧本过密都能被读出来", () => {
    const db = seed();

    const findings = collectStoryboardPlanFindings(db, "prj_1", "ep_1");
    const codes = findings.map((f) => f.code);

    expect(codes).toContain("dialogue_overflow");
    expect(codes).toContain("speaker_not_referenced");
    expect(codes).toContain("schema_incomplete");
    expect(codes).toContain("script_density");
    expect(findings.find((f) => f.code === "speaker_not_referenced")?.detail).toEqual({
      missingAssetIds: ["ast_su"],
    });
    expect(findings.find((f) => f.code === "schema_incomplete")?.detail).toEqual({
      missingFields: ["shotSize", "cameraMovement"],
    });
  });

  it("只看本集的分镜，且不改任何行", () => {
    const db = seed();
    const before = JSON.stringify(db.select().from(storyboards).all());

    const findings = collectStoryboardPlanFindings(db, "prj_1", "ep_2");

    expect(findings.flatMap((f) => f.shotIds)).not.toContain("sb_1");
    expect(JSON.stringify(db.select().from(storyboards).all())).toBe(before);
  });
});
