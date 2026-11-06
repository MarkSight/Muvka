import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createDb, runMigrations } from "../index.js";
import { projects } from "../schema.js";
import { createSliceDb, openSerializedDb, readSchemaJournalHead, serializeDb } from "../slice.js";

const migrationsFolder = join(__dirname, "..", "..", "drizzle");

function journalEntries(folder: string): { idx: number; tag: string }[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  return journal.entries;
}

/** 截断目录复制到 CALLIOPE_TEMP_ROOT 或 R: 下，不碰系统临时目录。 */
const scratchBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude/MarkArtLand/db-slice-test";
mkdirSync(scratchBase, { recursive: true });
const scratch = mkdtempSync(join(scratchBase, "slice-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** 复制迁移目录并把 journal 截到 `keepIdx`（含）：删掉更晚条目的 SQL 与快照。 */
function truncatedMigrations(keepIdx: number): string {
  const target = join(scratch, `upto-${keepIdx}`);
  cpSync(migrationsFolder, target, { recursive: true });
  const journalPath = join(target, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  for (const entry of journal.entries.filter((candidate) => candidate.idx > keepIdx)) {
    rmSync(join(target, `${entry.tag}.sql`), { force: true });
    rmSync(join(target, "meta", `${String(entry.idx).padStart(4, "0")}_snapshot.json`), {
      force: true,
    });
  }
  journal.entries = journal.entries.filter((entry) => entry.idx <= keepIdx);
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return target;
}

describe("项目切片库", () => {
  it("readSchemaJournalHead 返回迁移日志最后一条；指定目录时读该目录", () => {
    const entries = journalEntries(migrationsFolder);
    const last = entries[entries.length - 1];
    expect(readSchemaJournalHead()).toEqual({ idx: last?.idx, tag: last?.tag });
    expect(readSchemaJournalHead(migrationsFolder)).toEqual(readSchemaJournalHead());
    const earlier = truncatedMigrations((last?.idx ?? 1) - 1);
    expect(readSchemaJournalHead(earlier).idx).toBe((last?.idx ?? 1) - 1);
    expect(() => readSchemaJournalHead(join(scratch, "missing"))).toThrow();
  });

  it("createSliceDb 关闭外键检查，serializeDb / openSerializedDb 往返保持已迁移的数据", () => {
    const slice = createSliceDb();
    expect(slice.$client.pragma("foreign_keys", { simple: true })).toBe(0);
    slice
      .insert(projects)
      .values({ id: "prj_slice", userId: "archive", name: "Slice", createdAt: 1, updatedAt: 1 })
      .run();
    const bytes = serializeDb(slice);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes.byteLength).toBeGreaterThan(0);

    const reopened = openSerializedDb(bytes);
    expect(reopened.$client.pragma("foreign_keys", { simple: true })).toBe(0);
    expect(reopened.select().from(projects).all()).toMatchObject([
      { id: "prj_slice", userId: "archive", name: "Slice" },
    ]);
    reopened
      .insert(projects)
      .values({ id: "prj_more", userId: "archive", name: "More", createdAt: 2, updatedAt: 2 })
      .run();
    expect(slice.select().from(projects).all()).toHaveLength(1);
    slice.$client.close();
    reopened.$client.close();
  });

  it("按更早迁移序号构建的切片经 runMigrations 升级到当前结构，数据保留", () => {
    const head = readSchemaJournalHead();
    const older = truncatedMigrations(head.idx - 1);
    const stale = createDb(":memory:");
    runMigrations(stale, older);
    stale.$client.pragma("foreign_keys = OFF");
    // 旧结构没有更晚迁移才加的列，不能经当前 schema 的 insert 写入。
    stale.$client
      .prepare(
        "INSERT INTO projects (id, user_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("prj_old", "archive", "Old", 1, 1);
    const hasQueueTable = (db: ReturnType<typeof createDb>) =>
      Boolean(
        db.$client
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get("agent_queued_inputs"),
      );
    expect(hasQueueTable(stale)).toBe(false);

    const restored = openSerializedDb(serializeDb(stale));
    runMigrations(restored);
    expect(hasQueueTable(restored)).toBe(true);
    expect(restored.select().from(projects).all()).toMatchObject([{ id: "prj_old" }]);
    stale.$client.close();
    restored.$client.close();
  });
});
