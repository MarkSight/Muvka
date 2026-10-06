import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/*
 * 生成链路主动登记生产图片的媒体版本：从未打开过首页素材库的项目，资产出图后也要有
 * 「媒体版本 + 内容哈希」，否则连贯性编译对带引用的分镜一律 `reference_unavailable`。
 * Data Root 指向临时目录——测试绝不触碰真实 ~/.markartland。
 */

const dataDir = vi.hoisted(() => {
  const { mkdtempSync: mk } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: tmp } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const dir = mk(j(tmp(), "mal-project-media-sync-"));
  process.env.MARKARTLAND_DATA_DIR = dir;
  return dir;
});

const { createDb, runMigrations, assets, mediaAssetVersions, projects, storyboards, users } =
  await import("@markartland/db");
const { ensureProjectProductionMediaVersions } = await import("./projectMediaSync");
const { contentHashForLocation } = await import("./mediaContentHash");

const db = createDb(":memory:");
runMigrations(db);
db.insert(users)
  .values({ id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 })
  .run();
db.insert(projects)
  .values({ id: "prj_1", userId: "usr_1", name: "Drama", createdAt: 1, updatedAt: 1 })
  .run();

function writeImage(name: string, bytes: number[]): string {
  const dir = join(dataDir, "images");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(bytes));
  return path;
}

describe("ensureProjectProductionMediaVersions", () => {
  it("registers a hashed media version for a generated asset image, idempotently", () => {
    db.insert(assets)
      .values({
        id: "ast_hero",
        projectId: "prj_1",
        type: "character",
        name: "女主",
        generatedImagePath: writeImage("hero.png", [1, 2, 3]),
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect(db.select().from(mediaAssetVersions).all()).toHaveLength(0);

    ensureProjectProductionMediaVersions(db, "prj_1");
    ensureProjectProductionMediaVersions(db, "prj_1");

    const versions = db.select().from(mediaAssetVersions).all();
    expect(versions).toHaveLength(1);
    expect(versions[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(versions[0]?.ownerUserId).toBe("usr_1");
  });

  it("does nothing for an unknown project", () => {
    expect(() => ensureProjectProductionMediaVersions(db, "prj_missing")).not.toThrow();
  });
});

describe("contentHashForLocation", () => {
  it("resolves a path whose bytes were already registered under another path", () => {
    const first = writeImage("scene-a.png", [9, 9, 9]);
    const second = writeImage("scene-b.png", [9, 9, 9]);
    db.insert(assets)
      .values([
        {
          id: "ast_a",
          projectId: "prj_1",
          type: "scene",
          name: "A",
          generatedImagePath: first,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "ast_b",
          projectId: "prj_1",
          type: "scene",
          name: "B",
          generatedImagePath: second,
          createdAt: 1,
          updatedAt: 1,
        },
      ])
      .run();
    ensureProjectProductionMediaVersions(db, "prj_1");

    // 版本按内容哈希去重：只有一个路径有版本行，另一个靠内容回退拿到同一个哈希。
    const byFirst = contentHashForLocation(db, first);
    const bySecond = contentHashForLocation(db, second);
    expect(byFirst).toMatch(/^[a-f0-9]{64}$/);
    expect(bySecond).toBe(byFirst);
  });

  it("stays null for a missing file or bytes that were never registered", () => {
    expect(contentHashForLocation(db, join(dataDir, "images", "missing.png"))).toBeNull();
    const lonely = writeImage("never-registered.png", [7, 7, 7, 7]);
    expect(contentHashForLocation(db, lonely)).toBeNull();
  });
});

describe("storyboard images", () => {
  it("registers a media version for a storyboard frame so it can serve as a first-frame keyframe", () => {
    const frame = writeImage("frame-1.png", [5, 4, 3, 2]);
    db.insert(storyboards)
      .values({
        id: "sb_1",
        projectId: "prj_1",
        episode: 1,
        sceneNo: 1,
        order: 1,
        imagePath: frame,
        createdAt: 1,
        updatedAt: 1,
      } as never)
      .run();
    ensureProjectProductionMediaVersions(db, "prj_1");

    expect(contentHashForLocation(db, frame)).toMatch(/^[a-f0-9]{64}$/);
  });
});
