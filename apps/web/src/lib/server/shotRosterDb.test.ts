import { join } from "node:path";
import { assets, characterBios, createDb, runMigrations } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { buildShotCast } from "./shotRoster";

// 用仓库自己的 drizzle 迁移目录建内存库，保证读的是真实 character_bios 表结构。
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
  db.insert(characterBios)
    .values([
      { id: "bio_1", projectId: "prj_1", name: "林晚", gender: "女" },
      { id: "bio_2", projectId: "prj_1", name: "周川", gender: "" },
      { id: "bio_3", projectId: "prj_other", name: "苏澄", gender: "男" },
    ])
    .run();
  return db;
}

describe("buildShotCast（D-216 名册装配）", () => {
  const db = makeDb();

  it("B-216-cast-from-bio：bio 性别优先；B-216-no-characters：场景与道具不入名册", () => {
    const cast = buildShotCast(db, "prj_1", [
      { name: "出租车后座", type: "scene", description: "一个男人常坐的位置" },
      { name: "林晚", type: "character", description: "他" },
    ]);
    expect(cast).toEqual([{ gender: "female" }]);
    expect(buildShotCast(db, "prj_1", [{ name: "出租车后座", type: "scene" }])).toEqual([]);
  });

  it("bio 性别为空才从描述推断；冲突与无词为 unknown；他项目的 bio 不串用", () => {
    const cast = buildShotCast(db, "prj_1", [
      { name: "周川", type: "character", description: "三十岁的男设计师" },
      { name: "路人甲", type: "character", description: "男女不详" },
      { name: "苏澄", type: "character" },
    ]);
    expect(cast).toEqual([{ gender: "male" }, { gender: "unknown" }, { gender: "unknown" }]);
  });

  it("D-312：服装与发型锚点取自资产 structured.visualSpec，缺失时不带键", () => {
    db.insert(assets)
      .values([
        {
          id: "ast_cx",
          projectId: "prj_1",
          type: "character",
          name: "程叙",
          description: "34岁男性",
          prompt: "",
          structured: {
            visualSpec: {
              immutableTraits: ["东亚男性", "背头短发", "擅长谈判"],
              defaultCostume: ["深灰色西装", "深灰色西装", "丝绸领带", "皮鞋", "手表"],
            },
          },
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_plain",
          projectId: "prj_1",
          type: "character",
          name: "路人",
          description: "男",
          prompt: "",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    const cast = buildShotCast(db, "prj_1", [
      { name: "程叙", type: "character", description: "34岁男性" },
      { name: "路人", type: "character", description: "男" },
    ]);
    expect(cast[0]).toEqual({
      gender: "male",
      hair: "背头短发",
      outfit: "深灰色西装、丝绸领带、皮鞋",
    });
    expect(cast[1]).toEqual({ gender: "male" });
  });
});
