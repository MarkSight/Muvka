/**
 * 创建作用域（`creation_scopes`）加列迁移与回填的回归守卫。
 *
 * 为何这么测：旧库要能就地升级，就必须先按上一版迁移建好、灌入旧形状数据，再用当前迁移升级；
 * 只在当前 schema 上插数据测不出这条路径。fixture 会按 `packages/db/drizzle/meta/_journal.json`
 * 里 `idx <= 9` 的条目拼出一个上一版的迁移目录，让 SQLite 从旧形状升上来，并断言旧列一个不少
 * （drizzle 目录是冻结文件，这里只读不写）。
 * 守护的契约（设计 `docs/designs/2026-09-11-首页会话式生成与项目选择.md` D-022）：
 *   1. 新库零回填债：`creation_scopes` 为空，回填报告各项计数为 0，不凭空造 private 作用域。
 *   2. 旧库升级：每个项目建一条 `project` 作用域（id 形如 `scs-proj-<projectId>`），并给
 *      tasks/media_candidates 投影 `scope_id`；旧列全部保留。
 *   3. 回填幂等且自愈：作用域行被删掉后重跑，用同一确定性 id 重建，不产生重复或猜测。
 *   4. 解析不到项目的遗留 `projectId` 只记 `tasksUnknownProject`/`candidatesUnknownProject`
 *      并在 missingScope 里体现，绝不造 private 作用域顶替。
 * fixture 说明：旧库数据用一条 SQL 插入，id 取 `t1`/`c1` 这类固定值，时间戳取 20、30 等固定值；
 * 临时迁移目录用 `mkdtempSync` 建，`afterEach` 逐个删除。
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  type MarkArtLandDb,
  createDb,
  ensureCreationScopeBackfill,
  runMigrations,
} from "../index.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface Journal {
  entries: { idx: number; tag: string }[];
}

/** 读 drizzle 的迁移清单（冻结文件），拿 `entries` 列表用。 */
function journal(): Journal {
  return JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as Journal;
}

/**
 * 拼一个上一版发布时的迁移目录：只复制 `idx <= 9` 的 SQL 与其清单。
 * 目录交给 `runMigrations` 使用，调用方负责在 `afterEach` 里清理。
 */
function previousReleaseMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "markartland-scope-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  const legacyEntries = journal().entries.filter((entry) => entry.idx <= 9);
  for (const entry of legacyEntries) {
    copyFileSync(join(drizzleDir, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries: legacyEntries }),
  );
  return folder;
}

/** 绕过 drizzle 直接查真实表结构，断言的是升级后库里的列，不是 ORM 定义。 */
function columnNames(db: MarkArtLandDb, table: string): string[] {
  return (db.$client.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (column) => column.name,
  );
}

describe("creation scope additive migration and backfill", () => {
  /** 临时目录用完就删；用例失败也不留残留。 */
  afterEach(() => {
    while (temporaryFolders.length)
      rmSync(temporaryFolders.pop()!, { recursive: true, force: true });
  });

  it("a fresh database starts with zero backfill debt and no fabricated private scopes", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    const scopes = db.$client.prepare("SELECT COUNT(*) AS count FROM creation_scopes").get() as {
      count: number;
    };
    expect(scopes.count).toBe(0);
    const report = ensureCreationScopeBackfill(db);
    expect(report).toEqual({
      projectScopesCreated: 0,
      tasksBackfilled: 0,
      candidatesBackfilled: 0,
      tasksUnknownProject: 0,
      candidatesUnknownProject: 0,
      tasksMissingScope: 0,
      candidatesMissingScope: 0,
    });
    db.$client.close();
  });

  it("backfills project scopes and scope projections from a real legacy schema with two users", () => {
    const db = createDb(":memory:");
    // 完全按上一版发布的样子建库：旧迁移目录 + 旧形状数据。
    runMigrations(db, previousReleaseMigrations());
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('u1', 'alice', 'h', 'user', 'en', 1),
        ('u2', 'bob', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES
        ('p1', 'u1', 'Drama A', 10, 10),
        ('p2', 'u2', 'Promo B', 11, 11);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES
        ('t1', 'p1', 'video_generation', 'pending', '{}', 20),
        ('t2', 'p2', 'image_generation', 'pending', '{}', 21);
      INSERT INTO media_candidates (id, project_id, target_kind, target_id, media_kind, state, created_at) VALUES
        ('c1', 'p1', 'asset', 'a1', 'image', 'idle', 30),
        ('c2', 'p2', 'storyboard', 'sb1', 'video', 'idle', 31);
    `);
    // 旧列里还没有作用域投影。
    expect(columnNames(db, "tasks")).not.toContain("scope_id");
    expect(columnNames(db, "media_candidates")).not.toContain("scope_id");

    runMigrations(db, drizzleDir);

    const scopes = db.$client
      .prepare("SELECT id, kind, owner_user_id, project_id FROM creation_scopes ORDER BY id")
      .all() as { id: string; kind: string; owner_user_id: string; project_id: string | null }[];
    expect(scopes).toEqual([
      { id: "scs-proj-p1", kind: "project", owner_user_id: "u1", project_id: "p1" },
      { id: "scs-proj-p2", kind: "project", owner_user_id: "u2", project_id: "p2" },
    ]);
    const taskScope = (id: string) =>
      (
        db.$client.prepare("SELECT scope_id FROM tasks WHERE id = ?").get(id) as {
          scope_id: string;
        }
      ).scope_id;
    const candidateScope = (id: string) =>
      (
        db.$client.prepare("SELECT scope_id FROM media_candidates WHERE id = ?").get(id) as {
          scope_id: string;
        }
      ).scope_id;
    expect(taskScope("t1")).toBe("scs-proj-p1");
    expect(taskScope("t2")).toBe("scs-proj-p2");
    expect(candidateScope("c1")).toBe("scs-proj-p1");
    expect(candidateScope("c2")).toBe("scs-proj-p2");
    // 加列迁移不动任何旧列。
    for (const column of ["project_id", "retry_count", "max_retries", "payload"]) {
      expect(columnNames(db, "tasks")).toContain(column);
    }
    for (const column of ["project_id", "has_native_audio", "selected"]) {
      expect(columnNames(db, "media_candidates")).toContain(column);
    }
    db.$client.close();
  });

  it("is idempotent on repeated execution and self-heals corrupted projections", () => {
    const db = createDb(":memory:");
    runMigrations(db, previousReleaseMigrations());
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1', 'alice', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Drama A', 10, 10);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES ('t1', 'p1', 'video_generation', 'pending', '{}', 20);
    `);
    // `runMigrations`（当前版本）会就地完成回填；投影一致时，显式调用的回填钩子是空操作。
    runMigrations(db, drizzleDir);
    const settled = ensureCreationScopeBackfill(db);
    expect(settled).toEqual({
      projectScopesCreated: 0,
      tasksBackfilled: 0,
      candidatesBackfilled: 0,
      tasksUnknownProject: 0,
      candidatesUnknownProject: 0,
      tasksMissingScope: 0,
      candidatesMissingScope: 0,
    });

    // 模拟迁移中途崩溃留下的残骸：作用域行没了。重跑必须用同一确定性 id 重建，
    // 并顺带复核已有投影——既不重复也不猜测。
    db.$client.exec("DELETE FROM creation_scopes WHERE id = 'scs-proj-p1'");
    const healed = ensureCreationScopeBackfill(db);
    expect(healed.projectScopesCreated).toBe(1);
    expect(healed.tasksMissingScope).toBe(0);
    const healedTaskScope = (
      db.$client.prepare("SELECT scope_id FROM tasks WHERE id = 't1'").get() as {
        scope_id: string;
      }
    ).scope_id;
    expect(healedTaskScope).toBe("scs-proj-p1");
    const scopeCount = db.$client
      .prepare("SELECT COUNT(*) AS count FROM creation_scopes")
      .get() as {
      count: number;
    };
    expect(scopeCount.count).toBe(1);
    db.$client.close();
  });

  it("never guesses a private scope for an unresolvable legacy projectId", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1', 'alice', 'h', 'user', 'en', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES ('p1', 'u1', 'Drama A', 10, 10);
      INSERT INTO tasks (id, project_id, type, state, payload, created_at) VALUES
        ('t1', 'p1', 'video_generation', 'pending', '{}', 20),
        ('t2', 'ghost', 'video_generation', 'pending', '{}', 21);
    `);
    const report = ensureCreationScopeBackfill(db);
    expect(report.tasksBackfilled).toBe(1);
    expect(report.tasksUnknownProject).toBe(1);
    expect(report.tasksMissingScope).toBe(1);
    // 悬空行没有对应项目，不造 private 作用域顶替。
    const privateScopes = db.$client
      .prepare("SELECT COUNT(*) AS count FROM creation_scopes WHERE kind = 'private'")
      .get() as { count: number };
    expect(privateScopes.count).toBe(0);
    db.$client.close();
  });
});
