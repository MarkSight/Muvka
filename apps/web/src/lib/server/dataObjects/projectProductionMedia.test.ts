import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/*
 * 首页素材库 · 项目页签回归（2026-09-24）：一个从未在首页用过的项目也能列出它的
 * 生产图片（基础资产/派生资产），重复打开不重复导入，重新生成的图片替换旧条目。
 * Data Root 指向临时目录——测试绝不触碰真实 ~/.markartland。
 */

const dataDir = vi.hoisted(() => {
  const { mkdtempSync: mk } = require("node:fs") as typeof import("node:fs");
  const { tmpdir: tmp } = require("node:os") as typeof import("node:os");
  const { join: j } = require("node:path") as typeof import("node:path");
  const dir = mk(j(tmp(), "mal-project-media-"));
  process.env.MARKARTLAND_DATA_DIR = dir;
  return dir;
});

const mocks = vi.hoisted(() => ({ currentUserId: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ currentUserId: mocks.currentUserId }));

const { createDb, runMigrations, assets, derivedAssets, projects, users } = await import(
  "@markartland/db"
);
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));
const { GET } = await import("@/app/api/creation/assets/route");

runMigrations(db);
db.insert(users)
  .values([
    { id: "usr_1", name: "creator", passwordHash: "test-only", createdAt: 1 },
    { id: "usr_2", name: "other", passwordHash: "test-only", createdAt: 2 },
  ])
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

async function projectTab(userId: string) {
  mocks.currentUserId.mockResolvedValue(userId);
  const response = await GET(
    new Request("http://localhost/api/creation/assets?tab=project&projectId=prj_1&limit=40"),
  );
  return { status: response.status, body: (await response.json()) as { items: { id: string }[] } };
}

describe("project tab lists the project's production images", () => {
  const hero = writeImage("hero.png", [1, 2, 3]);
  db.insert(assets)
    .values({
      id: "ast_hero",
      projectId: "prj_1",
      type: "character",
      name: "女主",
      generatedImagePath: hero,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(derivedAssets)
    .values({
      id: "dva_rain",
      projectId: "prj_1",
      baseAssetId: "ast_hero",
      kind: "outfit",
      name: "雨衣",
      generatedImagePath: writeImage("rain.webp", [4, 5, 6]),
      createdAt: 2,
    })
    .run();

  it("works for a project never used on the creation home (no 404)", async () => {
    const { status, body } = await projectTab("usr_1");
    expect(status).toBe(200);
    expect(body.items).toHaveLength(2);
  });

  it("is idempotent across repeated opens", async () => {
    const { body } = await projectTab("usr_1");
    expect(body.items).toHaveLength(2);
  });

  it("a regenerated image replaces the stale entry of the same asset", async () => {
    const regenerated = writeImage("hero-v2.png", [7, 8, 9, 10]);
    db.update(assets).set({ generatedImagePath: regenerated }).run();
    const { body } = await projectTab("usr_1");
    expect(body.items).toHaveLength(2);
  });

  it("stays invisible to other users (统一 404)", async () => {
    expect((await projectTab("usr_2")).status).toBe(404);
  });
});
