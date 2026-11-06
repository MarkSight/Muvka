import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { createDb, runMigrations } from "../index.js";

/**
 * 视频候选失败终态的数据迁移（0019 SQL 末尾的 UPDATE）：
 * 失败终态（failed / expired）上遗留的 recovery_state = recovered 一律改为 ignored。
 *
 * 用「0019 之前的真实旧表形状」建库插入各种组合，验证只有符合条件的行被改，且其余列逐值不变。
 */
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

function previousReleaseFolder(): string {
  const journal = JSON.parse(readFileSync(join(drizzleDir, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  const entries = journal.entries.filter((entry) => entry.idx < 19);
  const folder = mkdtempSync(join(tmpdir(), "muvka-recovery-state-legacy-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  for (const entry of entries) {
    copyFileSync(join(drizzleDir, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`));
  }
  writeFileSync(
    join(folder, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "sqlite", entries }),
  );
  return folder;
}

afterEach(() => {
  for (const folder of temporaryFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** [id, state, recovery_state]：覆盖失败终态与各种不应被改的组合。 */
const SEEDS: [string, string, string][] = [
  ["v_failed_recovered", "failed", "recovered"],
  ["v_expired_recovered", "expired", "recovered"],
  ["v_succeeded_recovered", "succeeded", "recovered"],
  ["v_failed_pending", "failed", "pending"],
  ["v_failed_none", "failed", "none"],
  ["v_failed_ignored", "failed", "ignored"],
  ["v_failed_blocked", "failed", "blocked"],
  ["v_generating_recovered", "generating", "recovered"],
];

describe("视频候选失败终态 recovered -> ignored", () => {
  it("只改失败终态且 recovered 的行，其余行与其余列逐值不变，重跑结果一致", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: previousReleaseFolder() });
    db.$client.pragma("foreign_keys = OFF");
    const insert = db.$client.prepare(
      "INSERT INTO video_candidates (id, track_id, project_id, state, recovery_state, error_reason, remote_job_id, duration_sec, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    SEEDS.forEach(([id, state, recovery], index) => {
      insert.run(
        id,
        "t1",
        "p1",
        state,
        recovery,
        `reason ${index}`,
        `job_${index}`,
        index + 0.5,
        index + 1,
      );
    });
    const snapshot = () =>
      db.$client
        .prepare(
          "SELECT id, track_id, project_id, state, error_reason, remote_job_id, duration_sec, created_at FROM video_candidates ORDER BY id",
        )
        .all();
    const before = snapshot();

    runMigrations(db);
    runMigrations(db);

    expect(snapshot()).toEqual(before);
    const recovery = Object.fromEntries(
      (
        db.$client.prepare("SELECT id, recovery_state FROM video_candidates").all() as {
          id: string;
          recovery_state: string;
        }[]
      ).map((row) => [row.id, row.recovery_state]),
    );
    expect(recovery).toEqual({
      v_failed_recovered: "ignored",
      v_expired_recovered: "ignored",
      v_succeeded_recovered: "recovered",
      v_failed_pending: "pending",
      v_failed_none: "none",
      v_failed_ignored: "ignored",
      v_failed_blocked: "blocked",
      v_generating_recovered: "recovered",
    });
  });
});
