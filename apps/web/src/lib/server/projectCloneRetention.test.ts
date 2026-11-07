/**
 * 克隆共享文件的保留规则守卫（G54）：克隆经 `registerCloneMedia` 与源项目共享同一 dataRef
 * （不复制字节），并登记 `mediaAssetVersions` 版本持有者。`purgeProject` 的文件回收必须遵守
 * 「版本持有者保留 + 全项目引用复查」——清除任一项目都不得删除另一方仍引用的文件。
 *
 * 用真实克隆链路驱动：源项目行 + 磁盘文件 → `runProjectArchiveImport`（payload source kind
 * `"clone"`，内部 `openCloneSource` → `registerCloneMedia`）→ 逐项清purge断言文件仍在。
 * 文件的最终回收归媒体 GC（purge 不删版本行），这里只断言清除路径不误删。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E06-088d";
mkdirSync(tempBase, { recursive: true });
const dataDir = mkdtempSync(join(tempBase, "clone-retention-"));
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: holder.db }) }));

const { assets, createDb, mediaAssetVersions, projects, runMigrations, users } = await import(
  "@muvka/db"
);
const { TaskCenter } = await import("@muvka/tasks");
const { eq } = await import("drizzle-orm");
const { createImportShellProject } = await import("./dataObjects/projectCommands");
const { runProjectArchiveImport } = await import("./projectArchive/importArchive");
const { purgeProject } = await import("./projectDeletion");

type Db = ReturnType<typeof createDb>;
const context = { actor: "user" as const, source: "api" as const, operationId: "op" };

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("png-body"),
]);

function writeData(ref: string, content: Buffer): void {
  const full = join(dataDir, ...ref.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

/** 建库 + 源项目（含一个引用 storage/images/a.png 的角色资产），返回 db 与 TaskCenter。 */
async function buildSourceProject() {
  const db = createDb(":memory:");
  runMigrations(db);
  db.insert(users).values({ id: "usr_1", name: "u", passwordHash: "h", createdAt: 1 }).run();
  db.insert(projects)
    .values({
      id: "prj_src",
      userId: "usr_1",
      name: "Source project",
      importState: "ready",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  db.insert(assets)
    .values({
      id: "ast_src_00000000000000",
      projectId: "prj_src",
      type: "character",
      name: "Hero",
      prompt: "hero portrait",
      generatedImagePath: "storage/images/a.png",
      generationState: "succeeded",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  return { db, taskCenter: new TaskCenter(db, { pollMs: 100000 }) };
}

/** 走真实克隆链路：项目壳 + clone 导入任务 + runProjectArchiveImport。 */
async function cloneProject(db: Db, taskCenter: InstanceType<typeof TaskCenter>) {
  const shell = createImportShellProject(db, context, {
    name: "Source project copy",
    ownerUserId: "usr_1",
  });
  const task = taskCenter.create({
    projectId: shell.id,
    type: "project_archive_import",
    relatedObject: { kind: "project", id: shell.id },
    payload: { ownerUserId: "usr_1", source: { kind: "clone", sourceProjectId: "prj_src" } },
  });
  await runProjectArchiveImport(db, task, undefined);
  return shell.id;
}

function shellAssetPath(db: Db, shellId: string): string | undefined {
  return db
    .select()
    .from(assets)
    .where(eq(assets.projectId, shellId))
    .all()
    .map((row) => (row as { generatedImagePath?: string }).generatedImagePath)
    .find((path) => typeof path === "string");
}

beforeAll(() => {
  writeData("storage/images/a.png", PNG);
});

afterAll(() => {
  process.env.MUVKA_DATA_DIR = previousDataDir;
});

describe("克隆共享文件保留（G54）", () => {
  it("克隆与源项目共享同一 dataRef 并登记版本持有者", async () => {
    const { db, taskCenter } = await buildSourceProject();
    holder.db = db;
    const shellId = await cloneProject(db, taskCenter);

    expect(db.select().from(projects).where(eq(projects.id, shellId)).get()?.importState).toBe(
      "ready",
    );
    const importedPath = shellAssetPath(db, shellId);
    expect(importedPath).toBe("storage/images/a.png");
    const holderRow = db
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.dataRef, "storage/images/a.png"))
      .all();
    expect(holderRow.length).toBeGreaterThan(0);
    expect(readFileSync(join(dataDir, "storage/images/a.png"))).toEqual(PNG);
  });

  it("清除源项目后克隆项目引用的文件仍在且可读", async () => {
    const { db, taskCenter } = await buildSourceProject();
    holder.db = db;
    const shellId = await cloneProject(db, taskCenter);

    const purged = purgeProject(db, taskCenter, "prj_src", ["image"]);
    expect(purged.ok).toBe(true);
    expect(purged.deletedFiles).toBe(0);
    expect(
      db.select().from(assets).where(eq(assets.projectId, shellId)).all().length,
    ).toBeGreaterThan(0);
    expect(shellAssetPath(db, shellId)).toBe("storage/images/a.png");
    expect(existsSync(join(dataDir, "storage/images/a.png"))).toBe(true);
    expect(readFileSync(join(dataDir, "storage/images/a.png"))).toEqual(PNG);
  });

  it("反向清除克隆项目同样不删共享文件；版本行由媒体 GC 最终回收", async () => {
    const { db, taskCenter } = await buildSourceProject();
    holder.db = db;
    const shellId = await cloneProject(db, taskCenter);

    const purgedClone = purgeProject(db, taskCenter, shellId, ["image"]);
    expect(purgedClone.ok).toBe(true);
    expect(purgedClone.deletedFiles).toBe(0);
    expect(existsSync(join(dataDir, "storage/images/a.png"))).toBe(true);
    expect(readFileSync(join(dataDir, "storage/images/a.png"))).toEqual(PNG);
    // 版本持有者行不随项目清除（生命周期归媒体 GC），共享文件因此仍被持有。
    expect(
      db
        .select()
        .from(mediaAssetVersions)
        .where(eq(mediaAssetVersions.dataRef, "storage/images/a.png"))
        .all().length,
    ).toBeGreaterThan(0);
  });
});
