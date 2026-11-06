/**
 * 项目包写入器（D-1112 第 6 步）：在调用方事务内按数据地图顺序插入已重映射的行，项目壳只更新、不覆盖归属字段。
 * 真实 SQLite（内存库）：延迟外键、项目壳保留 id / userId / importState、会话类表拒绝、丢弃列被报告。
 */
import { join } from "node:path";
import {
  assets,
  createDb,
  eq,
  projects,
  runMigrations,
  scriptWorkspaces,
  storyboards,
  users,
  videoTracks,
} from "@muvka/db";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createImportShellProject } from "../dataObjects/projectCommands";
import { writeImportedRows } from "./importWriter";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const context = { actor: "user" as const, source: "api" as const, operationId: "op" };

let db: ReturnType<typeof createDb>;
let shellId: string;

beforeEach(() => {
  db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "u1", name: "One", passwordHash: "x", locale: "en", createdAt: 1 })
    .run();
  shellId = createImportShellProject(db, context, { name: "shell", ownerUserId: "u1" }).id;
});

function rows(entries: Record<string, Record<string, unknown>[]>) {
  return new Map(Object.entries(entries));
}

function slicedProjectRow() {
  return {
    id: "prj_old",
    userId: "archive",
    name: "Sliced name",
    intro: "from the package",
    projectType: "comic_drama",
    genre: "fantasy",
    deletedAt: 99,
    purgeMediaKinds: ["image"],
    importState: "ready",
    createdAt: 5,
    updatedAt: 6,
  };
}

describe("writeImportedRows", () => {
  it("项目壳只更新切片字段，id / userId / deletedAt / purgeMediaKinds / importState 保持壳的值", () => {
    db.transaction((tx) => {
      const result = writeImportedRows(tx, {
        shellProjectId: shellId,
        rowsByTable: rows({ projects: [slicedProjectRow()] }),
      });
      expect(result.inserted.projects).toBeUndefined();
    });
    const shell = db.select().from(projects).where(eq(projects.id, shellId)).get();
    expect(shell).toMatchObject({
      id: shellId,
      userId: "u1",
      name: "Sliced name",
      intro: "from the package",
      genre: "fantasy",
      deletedAt: 0,
      purgeMediaKinds: [],
      importState: "importing",
    });
    expect(db.select().from(projects).where(eq(projects.id, "prj_old")).get()).toBeUndefined();
  });

  it("在延迟外键下插入全部 include 行（子表排在父表前面也成功），返回每表计数", () => {
    const base = { projectId: shellId, createdAt: 1, updatedAt: 1 };
    const result = db.transaction((tx) => {
      tx.run(sql`PRAGMA defer_foreign_keys = ON`);
      return writeImportedRows(tx, {
        shellProjectId: shellId,
        rowsByTable: rows({
          // storyboards 在数据地图里排在 videoTracks 之前，且外键指向它
          videoTracks: [{ id: "trk_1", order: 0, ...base }],
          storyboards: [{ id: "sb_1", order: 0, trackId: "trk_1", ...base }],
          scriptWorkspaces: [{ id: "sws_1", projectId: shellId, kind: "skeleton", updatedAt: 1 }],
        }),
      });
    });
    expect(result.inserted).toEqual({ storyboards: 1, videoTracks: 1, scriptWorkspaces: 1 });
    expect(db.select().from(storyboards).all()).toHaveLength(1);
    expect(db.select().from(videoTracks).all()).toHaveLength(1);
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(1);
  });

  it("宽表按小批次插入：120 行资产全部写入", () => {
    const many = Array.from({ length: 120 }, (_, i) => ({
      id: `ast_${i}`,
      projectId: shellId,
      type: "character",
      name: `A${i}`,
      createdAt: 1,
      updatedAt: 1,
    }));
    const result = db.transaction((tx) =>
      writeImportedRows(tx, { shellProjectId: shellId, rowsByTable: rows({ assets: many }) }),
    );
    expect(result.inserted.assets).toBe(120);
    expect(db.select().from(assets).all()).toHaveLength(120);
  });

  it("传入四张 Agent 表或其他非 include 表的行即拒绝，且不写任何行", () => {
    for (const table of [
      "agentSessions",
      "agentContextPins",
      "agentDecisionCandidates",
      "approvalEvents",
      "tasks",
    ]) {
      expect(() =>
        db.transaction((tx) =>
          writeImportedRows(tx, {
            shellProjectId: shellId,
            rowsByTable: rows({
              scriptWorkspaces: [
                { id: "sws_x", projectId: shellId, kind: "skeleton", updatedAt: 1 },
              ],
              [table]: [{ id: "x" }],
            }),
          }),
        ),
      ).toThrow(`import_writer_forbidden_table:${table}`);
    }
    expect(db.select().from(scriptWorkspaces).all()).toHaveLength(0);
  });

  it("这些表没有行时照常通过（切片库里它们只有结构）", () => {
    expect(() =>
      db.transaction((tx) =>
        writeImportedRows(tx, {
          shellProjectId: shellId,
          rowsByTable: rows({ agentSessions: [], tasks: [], approvalEvents: [] }),
        }),
      ),
    ).not.toThrow();
  });

  it("切片里有而当前 schema 没有的列被丢弃并报告", () => {
    const result = db.transaction((tx) =>
      writeImportedRows(tx, {
        shellProjectId: shellId,
        rowsByTable: rows({
          assets: [
            {
              id: "ast_1",
              projectId: shellId,
              type: "character",
              name: "A",
              legacyColumn: "gone",
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        }),
      }),
    );
    expect(result.droppedColumns).toEqual(["assets.legacyColumn"]);
    expect(db.select().from(assets).get()?.name).toBe("A");
  });
});
