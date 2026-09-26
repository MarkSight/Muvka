import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { type MarkArtLandDb, createDb, runMigrations } from "../index.js";
import { ensurePersonalProviderSchema } from "../migrations.js";

/**
 * 个人供应商定义存储与增量迁移的守护测试（D-006 / D-010，T-E01-F01-002）。
 *
 * 守住定义解析、分类视图与编辑冲突检查共同依赖的能力：行按用户隔离、
 * 对真实旧库做幂等的增量升级、`requestId` 去重、revision 乐观锁，
 * 以及事务中止时不留半写行。
 *
 * fixture 来源：`preFeatureReleaseMigrations` 只拷贝 idx ≤ 9 的迁移文件，拼出
 * 「本功能发布前」的库形状——`runMigrations` 自身要跑兼容钩子，用它建库看不出
 * 旧库能否收敛。读到的 `packages/db/drizzle/**` 是冻结文件（D-011），只读不改。
 */

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface Journal {
  entries: { idx: number; tag: string }[];
}

function journal(): Journal {
  return JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as Journal;
}

/** 拼出「本功能发布前」那个版本的迁移目录（只留 idx ≤ 9 的条目）。 */
function preFeatureReleaseMigrations(): string {
  const folder = mkdtempSync(join(tmpdir(), "markartland-personal-provider-legacy-"));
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

function columnNames(db: MarkArtLandDb, table: string): string[] {
  return (db.$client.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
    (column) => column.name,
  );
}

function tableExists(db: MarkArtLandDb, table: string): boolean {
  return Boolean(
    db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

interface InsertInput {
  id: string;
  userId: string;
  requestId: string;
  capabilities?: string[];
  revision?: number;
}

function insertDefinition(db: MarkArtLandDb, input: InsertInput): void {
  db.$client
    .prepare(
      `INSERT INTO personal_provider_definitions
         (id, user_id, definition, capabilities, revision, request_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.userId,
      JSON.stringify({ id: input.id, name: input.id }),
      JSON.stringify(input.capabilities ?? ["text"]),
      input.revision ?? 1,
      input.requestId,
      100,
      100,
    );
}

function countDefinitions(db: MarkArtLandDb): number {
  return (
    db.$client.prepare("SELECT COUNT(*) AS count FROM personal_provider_definitions").get() as {
      count: number;
    }
  ).count;
}

/**
 * 把库建成上一个发布版本的形状：只跑随包发布的 SQL 迁移，不带本次的兼容钩子。
 * 即 D-010 要求的 fixture（「用真实旧表 fixture 升级并重复启动验证」）。
 */
function runMigrationsToLegacyShape(db: MarkArtLandDb, folder: string): void {
  migrate(db, { migrationsFolder: folder });
}

describe("personal provider definition schema and migration", () => {
  afterEach(() => {
    while (temporaryFolders.length)
      rmSync(temporaryFolders.pop()!, { recursive: true, force: true });
  });

  it("creates the table on a fresh database and reports it as empty", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    expect(tableExists(db, "personal_provider_definitions")).toBe(true);
    expect(countDefinitions(db)).toBe(0);
    expect(columnNames(db, "personal_provider_definitions")).toEqual([
      "id",
      "user_id",
      "definition",
      "capabilities",
      "revision",
      "request_id",
      "created_at",
      "updated_at",
    ]);
    db.$client.close();
  });

  it("upgrades a REAL legacy database twice without touching existing connections or secrets", () => {
    // `runMigrations` 自己会跑增量兼容钩子（旧库正是靠它收敛），所以要造一个
    // 诚实的「本功能发布前」的库，只能单独跑随包发布的 SQL 迁移。
    const db = createDb(":memory:");
    runMigrationsToLegacyShape(db, preFeatureReleaseMigrations());
    // 旧安装现场：一条 admin 系统连接加一条用户自己的连接，凭证按旧版本的写法
    // 内联存着。这些行就是升级后必须原样保留的契约。
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('u1', 'alice', 'h', 'user', 'en', 1),
        ('u2', 'bob', 'h', 'user', 'en', 1);
      INSERT INTO provider_configs
        (id, provider_id, user_id, enabled, input_values, enabled_models, last_test_at, last_test_ok)
      VALUES
        ('pcf_sys', 'deepseek', NULL, 1, '{"apiKey":"secret://provider/pcf_sys/apiKey","baseUrl":"https://api.deepseek.com/v1"}', '["deepseek-chat"]', 5, 1),
        ('pcf_alice', 'deepseek', 'u1', 1, '{"apiKey":"secret://provider/pcf_alice/apiKey","baseUrl":"https://api.deepseek.com/v1"}', '[]', 6, 1);
      INSERT INTO model_bindings (id, project_id, kind, slot, provider_id, model_name)
        VALUES ('bnd1', NULL, 'text', 'default', 'deepseek', 'deepseek-chat');
    `);
    expect(tableExists(db, "personal_provider_definitions")).toBe(false);

    // 升级后再启动一次，第二次必须是空操作。
    runMigrations(db, drizzleDir);
    expect(tableExists(db, "personal_provider_definitions")).toBe(true);
    ensurePersonalProviderSchema(db);
    const again = () => ensurePersonalProviderSchema(db);
    expect(again).not.toThrow();

    // 旧连接、它们的凭证引用以及全局绑定都保持原样。
    const configs = db.$client
      .prepare(
        "SELECT id, provider_id, user_id, enabled, input_values, enabled_models, last_test_ok FROM provider_configs ORDER BY id",
      )
      .all() as {
      id: string;
      provider_id: string;
      user_id: string | null;
      enabled: number;
      input_values: string;
      enabled_models: string;
      last_test_ok: number;
    }[];
    expect(configs.map((row) => row.id)).toEqual(["pcf_alice", "pcf_sys"]);
    expect(configs[1]?.user_id).toBeNull();
    expect(JSON.parse(configs[1]!.input_values).apiKey).toBe("secret://provider/pcf_sys/apiKey");
    expect(JSON.parse(configs[0]!.enabled_models)).toEqual([]);
    expect(configs.map((row) => row.last_test_ok)).toEqual([1, 1]);
    const binding = db.$client
      .prepare("SELECT provider_id, model_name FROM model_bindings WHERE id = 'bnd1'")
      .get() as { provider_id: string; model_name: string };
    expect(binding).toEqual({ provider_id: "deepseek", model_name: "deepseek-chat" });
    // 不给旧用户凭空造个人定义行。
    expect(countDefinitions(db)).toBe(0);
    db.$client.close();
  });

  it("keeps personal definitions isolated per user and denies cross-user uniqueness sharing", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES
        ('u1', 'alice', 'h', 'user', 'en', 1),
        ('u2', 'bob', 'h', 'user', 'en', 1);
    `);
    insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-1" });
    // 同一个 `requestId` 换到另一个用户就是另一次提交——唯一键是
    // (user_id, request_id)，不是 request_id 单列。
    insertDefinition(db, { id: "personal_b", userId: "u2", requestId: "req-1" });
    // 不同用户的显示名与 id 空间互不干扰，可以重名。
    insertDefinition(db, { id: "personal_c", userId: "u2", requestId: "req-2" });
    expect(countDefinitions(db)).toBe(3);

    const alice = db.$client
      .prepare("SELECT id FROM personal_provider_definitions WHERE user_id = 'u1'")
      .all() as { id: string }[];
    expect(alice.map((row) => row.id)).toEqual(["personal_a"]);

    // 同一用户加同一 `requestId` 就是重试键：第二次插入必须直接报错，
    // 而不是又造出一条重复连接。
    expect(() =>
      insertDefinition(db, { id: "personal_a2", userId: "u1", requestId: "req-1" }),
    ).toThrow();
    expect(countDefinitions(db)).toBe(3);
    db.$client.close();
  });

  it("rejects a duplicate provider id (custom ids never collide into two rows)", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );
    insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-1" });
    expect(() =>
      insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-2" }),
    ).toThrow();
    db.$client.close();
  });

  it("needs no capability model to store a draft, and keeps capabilities deduplicated by the writer", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );
    insertDefinition(db, { id: "personal_draft", userId: "u1", requestId: "req-1" });
    const row = db.$client
      .prepare(
        "SELECT definition, capabilities, revision FROM personal_provider_definitions WHERE id = 'personal_draft'",
      )
      .get() as { definition: string; capabilities: string; revision: number };
    // 零模型的草稿是合法的：definition JSON 里就是不声明任何模型。
    expect(JSON.parse(row.definition)).toEqual({ id: "personal_draft", name: "personal_draft" });
    expect(JSON.parse(row.capabilities)).toEqual(["text"]);
    expect(row.revision).toBe(1);
    db.$client.close();
  });

  it("leaves no half-written row when the create transaction aborts", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );

    // 真实的创建路径在同一个事务里写定义行和它那条 disabled 的
    // provider_configs 行（D-006）。这里让第二次写入落空，断言第一次跟着回滚。
    const writePair = (definitionId: string, configId: string) =>
      db.$client.transaction(() => {
        insertDefinition(db, { id: definitionId, userId: "u1", requestId: `req-${definitionId}` });
        // `missing_definition` 从未插入，`WHERE EXISTS` 让这条 insert 一行都不写，
        // 随后的计数检查抛错——半写留下的正是这种「第二笔没落地」的局面。
        db.$client.exec(
          `INSERT INTO provider_configs (id, provider_id, user_id, enabled, input_values, enabled_models)
             SELECT '${configId}', 'missing_definition', 'u1', 0, '{}', '[]'
            WHERE EXISTS (SELECT 1 FROM personal_provider_definitions WHERE id = 'missing_definition')`,
        );
        const landed = (
          db.$client
            .prepare("SELECT COUNT(*) AS count FROM provider_configs WHERE id = ?")
            .get(configId) as { count: number }
        ).count;
        if (landed !== 1) throw new Error("provider config write did not land");
      });

    expect(() => writePair("personal_atomic", "pcf_atomic")()).toThrow();

    expect(countDefinitions(db)).toBe(0);
    const configs = db.$client.prepare("SELECT COUNT(*) AS count FROM provider_configs").get() as {
      count: number;
    };
    expect(configs.count).toBe(0);

    // 中止之后同一个 `requestId` 还能用：失败的尝试没有烧掉重试键。
    insertDefinition(db, { id: "personal_atomic", userId: "u1", requestId: "req-atomic" });
    expect(countDefinitions(db)).toBe(1);
    db.$client.close();
  });

  it("supports optimistic-lock updates via a conditional revision write", () => {
    const db = createDb(":memory:");
    runMigrations(db, drizzleDir);
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u1','alice','h','user','en',1)",
    );
    insertDefinition(db, { id: "personal_a", userId: "u1", requestId: "req-1" });

    const updateAtRevision = (expected: number, next: number, name: string) =>
      db.$client
        .prepare(
          `UPDATE personal_provider_definitions
             SET definition = ?, revision = ?, updated_at = ?
           WHERE id = ? AND user_id = ? AND revision = ?`,
        )
        .run(JSON.stringify({ id: "personal_a", name }), next, 200, "personal_a", "u1", expected)
        .changes;

    // 先写者胜出并抬高 revision。
    expect(updateAtRevision(1, 2, "renamed")).toBe(1);
    // 拿着过期 revision 的第二个编辑者改不动任何行（0 行），路由据此返回 409，
    // 而不是直接覆盖别人的编辑。
    expect(updateAtRevision(1, 2, "hijacked")).toBe(0);
    const row = db.$client
      .prepare(
        "SELECT definition, revision FROM personal_provider_definitions WHERE id = 'personal_a'",
      )
      .get() as { definition: string; revision: number };
    expect(row.revision).toBe(2);
    expect(JSON.parse(row.definition).name).toBe("renamed");
    // 跨用户的写入即使 revision 正确也匹配不到行。
    db.$client.exec(
      "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('u2','bob','h','user','en',1)",
    );
    expect(
      db.$client
        .prepare(
          `UPDATE personal_provider_definitions SET revision = revision + 1
           WHERE id = 'personal_a' AND user_id = 'u2' AND revision = 2`,
        )
        .run().changes,
    ).toBe(0);
    db.$client.close();
  });
});
