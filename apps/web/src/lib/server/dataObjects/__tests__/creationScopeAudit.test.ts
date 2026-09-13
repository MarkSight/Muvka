import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  creationScopes,
  mediaCandidates,
  projects,
  runMigrations,
  tasks,
  users,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { auditCreationScopeProjection, repairCreationScopeProjection } from "../creationScopeAudit";

// __tests__/ → dataObjects → server → lib → src → web → apps → 仓库根：7 层。
const DRIZZLE_DIR = fileURLToPath(
  new URL("../../../../../../../packages/db/drizzle", import.meta.url),
);

const T0 = 1_700_000_000_000;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seedUsersAndProjects(db: MarkArtLandDb): void {
  db.insert(users)
    .values([
      { id: "usr_1", name: "Alice", passwordHash: "hash-a", createdAt: T0 },
      { id: "usr_2", name: "Bob", passwordHash: "hash-b", createdAt: T0 },
    ])
    .run();
  db.insert(projects)
    .values([
      { id: "prj_1", userId: "usr_1", name: "P1", createdAt: T0, updatedAt: T0 },
      { id: "prj_2", userId: "usr_2", name: "P2", createdAt: T0, updatedAt: T0 },
    ])
    .run();
}

// 故意用非确定性 id（不用 'scs-proj-<projectId>'），证明审计只按
// kind='project' + project_id 查询推导期望 scope，不假设 id 格式。
function seedScopes(db: MarkArtLandDb): void {
  db.insert(creationScopes)
    .values([
      { id: "scs-priv-1", kind: "private", ownerUserId: "usr_1", createdAt: T0 },
      { id: "scs-priv-2", kind: "private", ownerUserId: "usr_2", createdAt: T0 },
      { id: "scs-1", kind: "project", ownerUserId: "usr_1", projectId: "prj_1", createdAt: T0 },
      { id: "scs-2", kind: "project", ownerUserId: "usr_2", projectId: "prj_2", createdAt: T0 },
    ])
    .run();
}

function insertTask(
  db: MarkArtLandDb,
  id: string,
  projectId: string,
  scopeId: string | null,
): void {
  db.insert(tasks)
    .values({ id, projectId, scopeId, type: "video_generation", createdAt: T0 })
    .run();
}

function insertCandidate(
  db: MarkArtLandDb,
  id: string,
  projectId: string,
  scopeId: string | null,
): void {
  db.insert(mediaCandidates)
    .values({
      id,
      projectId,
      scopeId,
      targetKind: "storyboard",
      targetId: "sb_1",
      mediaKind: "video",
      createdAt: T0,
    })
    .run();
}

function taskScope(db: MarkArtLandDb, id: string): string | null {
  return (
    db.select({ scopeId: tasks.scopeId }).from(tasks).where(eq(tasks.id, id)).get()?.scopeId ?? null
  );
}

function candidateScope(db: MarkArtLandDb, id: string): string | null {
  return (
    db
      .select({ scopeId: mediaCandidates.scopeId })
      .from(mediaCandidates)
      .where(eq(mediaCandidates.id, id))
      .get()?.scopeId ?? null
  );
}

function rowIds(issues: { rowId: string }[]): string[] {
  return issues.map((issue) => issue.rowId);
}

describe("auditCreationScopeProjection", () => {
  it("正常库：四类问题全空，计数与扫描行数一致", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    seedScopes(db);
    insertTask(db, "tsk_ok_1", "prj_1", "scs-1");
    insertTask(db, "tsk_ok_2", "prj_2", "scs-2");
    insertCandidate(db, "cand_ok_1", "prj_1", "scs-1");

    const report = auditCreationScopeProjection(db);

    expect(report.missing).toEqual([]);
    expect(report.mismatched).toEqual([]);
    expect(report.danglingScope).toEqual([]);
    expect(report.unresolvableProject).toEqual([]);
    expect(report.counts).toEqual({
      tasksScanned: 2,
      mediaCandidatesScanned: 1,
      missing: 0,
      mismatched: 0,
      danglingScope: 0,
      unresolvableProject: 0,
    });
    expect(typeof report.checkedAt).toBe("number");
  });

  it("缺失：project 与 scope 都存在但投影为 NULL，精确列出并给出期望 scopeId", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    seedScopes(db);
    insertTask(db, "tsk_gap", "prj_1", null);
    insertCandidate(db, "cand_gap", "prj_2", null);

    const report = auditCreationScopeProjection(db);

    expect(report.missing).toEqual([
      {
        table: "tasks",
        rowId: "tsk_gap",
        projectId: "prj_1",
        scopeId: null,
        expectedScopeId: "scs-1",
      },
      {
        table: "media_candidates",
        rowId: "cand_gap",
        projectId: "prj_2",
        scopeId: null,
        expectedScopeId: "scs-2",
      },
    ]);
    expect(report.mismatched).toEqual([]);
    expect(report.danglingScope).toEqual([]);
    expect(report.unresolvableProject).toEqual([]);
  });

  it("错配：投影指向另一个项目的 scope", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    seedScopes(db);
    insertTask(db, "tsk_swap", "prj_1", "scs-2");
    insertCandidate(db, "cand_swap", "prj_2", "scs-1");

    const report = auditCreationScopeProjection(db);

    expect(report.mismatched).toEqual([
      {
        table: "tasks",
        rowId: "tsk_swap",
        projectId: "prj_1",
        scopeId: "scs-2",
        expectedScopeId: "scs-1",
      },
      {
        table: "media_candidates",
        rowId: "cand_swap",
        projectId: "prj_2",
        scopeId: "scs-1",
        expectedScopeId: "scs-2",
      },
    ]);
    expect(report.missing).toEqual([]);
    expect(report.danglingScope).toEqual([]);
    expect(report.unresolvableProject).toEqual([]);
  });

  it("孤儿与不可解析：悬空投影与 ghost/空 projectId 各归其类，不被误报为缺失", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    seedScopes(db);
    insertTask(db, "tsk_dangling", "prj_1", "scs-gone");
    insertTask(db, "tsk_ghost", "ghost", null);
    insertCandidate(db, "cand_blank", "", null);

    const report = auditCreationScopeProjection(db);

    expect(report.danglingScope).toEqual([
      {
        table: "tasks",
        rowId: "tsk_dangling",
        projectId: "prj_1",
        scopeId: "scs-gone",
        expectedScopeId: "scs-1",
      },
    ]);
    expect(report.unresolvableProject).toEqual([
      {
        table: "tasks",
        rowId: "tsk_ghost",
        projectId: "ghost",
        scopeId: null,
        expectedScopeId: null,
      },
      {
        table: "media_candidates",
        rowId: "cand_blank",
        projectId: "",
        scopeId: null,
        expectedScopeId: null,
      },
    ]);
    expect(report.missing).toEqual([]);
    expect(report.mismatched).toEqual([]);
  });
});

describe("repairCreationScopeProjection", () => {
  it("修复幂等：缺失与可推导错配被重推导，孤儿/不可解析/迁移中断行保持原样", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    seedScopes(db);
    // 迁移中断 fixture：项目行存在但 project scope 行尚未建成。
    db.insert(projects)
      .values({ id: "prj_3", userId: "usr_1", name: "P3", createdAt: T0, updatedAt: T0 })
      .run();
    insertTask(db, "tsk_missing", "prj_1", null);
    insertTask(db, "tsk_mismatch", "prj_1", "scs-2");
    insertCandidate(db, "cand_missing", "prj_2", null);
    insertTask(db, "tsk_dangling", "prj_1", "scs-gone");
    insertTask(db, "tsk_ghost", "ghost", null);
    insertTask(db, "tsk_no_scope", "prj_3", "scs-priv-1");
    insertTask(db, "tsk_no_scope_null", "prj_3", null);

    const first = repairCreationScopeProjection(db);

    expect(first.repaired).toBe(3);
    // 迁移中断：期望 scope 不存在，无法重推导，留在报告中。
    expect(first.remaining.missing).toEqual([
      {
        table: "tasks",
        rowId: "tsk_no_scope_null",
        projectId: "prj_3",
        scopeId: null,
        expectedScopeId: null,
      },
    ]);
    expect(first.remaining.mismatched).toEqual([
      {
        table: "tasks",
        rowId: "tsk_no_scope",
        projectId: "prj_3",
        scopeId: "scs-priv-1",
        expectedScopeId: null,
      },
    ]);
    expect(rowIds(first.remaining.danglingScope)).toEqual(["tsk_dangling"]);
    expect(rowIds(first.remaining.unresolvableProject)).toEqual(["tsk_ghost"]);

    // 数据库状态：修复行落位，未修复行原样。
    expect(taskScope(db, "tsk_missing")).toBe("scs-1");
    expect(taskScope(db, "tsk_mismatch")).toBe("scs-1");
    expect(candidateScope(db, "cand_missing")).toBe("scs-2");
    expect(taskScope(db, "tsk_dangling")).toBe("scs-gone");
    expect(taskScope(db, "tsk_ghost")).toBeNull();
    expect(taskScope(db, "tsk_no_scope")).toBe("scs-priv-1");
    expect(taskScope(db, "tsk_no_scope_null")).toBeNull();

    const second = repairCreationScopeProjection(db);

    expect(second.repaired).toBe(0);
    expect(second.remaining.missing).toEqual(first.remaining.missing);
    expect(second.remaining.mismatched).toEqual(first.remaining.mismatched);
    expect(rowIds(second.remaining.danglingScope)).toEqual(["tsk_dangling"]);
    expect(rowIds(second.remaining.unresolvableProject)).toEqual(["tsk_ghost"]);
  });

  it("软删项目：投影仍按该项目 scope 推导，软删不改变 scope 归属", () => {
    const db = makeDb();
    seedUsersAndProjects(db);
    seedScopes(db);
    db.update(projects)
      .set({ deletedAt: T0 + 60_000 })
      .where(eq(projects.id, "prj_1"))
      .run();
    insertTask(db, "tsk_soft", "prj_1", null);
    insertTask(db, "tsk_soft_wrong", "prj_1", "scs-2");
    insertCandidate(db, "cand_soft", "prj_1", null);

    const report = auditCreationScopeProjection(db);

    expect(report.unresolvableProject).toEqual([]);
    expect(report.missing).toEqual([
      {
        table: "tasks",
        rowId: "tsk_soft",
        projectId: "prj_1",
        scopeId: null,
        expectedScopeId: "scs-1",
      },
      {
        table: "media_candidates",
        rowId: "cand_soft",
        projectId: "prj_1",
        scopeId: null,
        expectedScopeId: "scs-1",
      },
    ]);
    expect(report.mismatched).toEqual([
      {
        table: "tasks",
        rowId: "tsk_soft_wrong",
        projectId: "prj_1",
        scopeId: "scs-2",
        expectedScopeId: "scs-1",
      },
    ]);

    const { repaired, remaining } = repairCreationScopeProjection(db);

    expect(repaired).toBe(3);
    expect(remaining.missing).toEqual([]);
    expect(remaining.mismatched).toEqual([]);
    expect(remaining.unresolvableProject).toEqual([]);
    expect(taskScope(db, "tsk_soft")).toBe("scs-1");
    expect(taskScope(db, "tsk_soft_wrong")).toBe("scs-1");
    expect(candidateScope(db, "cand_soft")).toBe("scs-1");
  });
});
