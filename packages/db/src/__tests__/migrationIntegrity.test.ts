import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 迁移完整性守护（20260706-schema压平与迁移基线化）。
 *
 * 压平后的铁律：迁移目录必须自洽——journal ↔ .sql 文件 ↔ meta snapshot 三者
 * 一一对应，无孤儿文件、无重复 idx 前缀。此前 `0014_dapper_archangel.sql`
 * 曾以未登记 journal 的孤儿身份（且与 0013 逐字节重复）躺在目录里，drizzle
 * regenerate 反复把 video_candidates 重新 diff 进来。这个 tripwire 保证
 * `drizzle-kit generate` 手滑再长出孤儿/重复迁移时 CI 立刻报红。
 */
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

interface Journal {
  entries: { idx: number; tag: string }[];
}

function loadJournal(): Journal {
  return JSON.parse(readFileSync(`${drizzleDir}/meta/_journal.json`, "utf8"));
}

describe("migration integrity", () => {
  const journal = loadJournal();
  const sqlFiles = readdirSync(drizzleDir).filter((f) => f.endsWith(".sql"));
  const snapshots = readdirSync(`${drizzleDir}/meta`).filter((f) => f.endsWith("_snapshot.json"));

  it("journal 的每条目都有对应 .sql 与 snapshot，且无未登记的孤儿文件", () => {
    const journalTags = journal.entries.map((e) => e.tag).sort();
    const sqlTags = sqlFiles.map((f) => f.replace(/\.sql$/, "")).sort();
    // 双向一致：没有孤儿 .sql（未登记 journal），也没有 journal 指向缺失文件。
    expect(sqlTags).toEqual(journalTags);
    // 每个 journal idx 有对应的 NNNN_snapshot.json。
    const snapshotIdx = snapshots
      .map((f) => Number.parseInt(f.slice(0, 4), 10))
      .sort((a, b) => a - b);
    const journalIdx = journal.entries.map((e) => e.idx).sort((a, b) => a - b);
    expect(snapshotIdx).toEqual(journalIdx);
  });

  it("idx 前缀唯一：不存在两个迁移共享同一 NNNN 编号（防重复迁移复发）", () => {
    const prefixes = sqlFiles.map((f) => f.slice(0, 4));
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("已基线化为单一迁移：目录只有一个 baseline，无历史累积", () => {
    // 压平的既定终态。将来正常演进会增加迁移，届时应更新此断言并写明原因。
    expect(sqlFiles).toEqual(["0000_baseline.sql"]);
    expect(journal.entries).toHaveLength(1);
    expect(journal.entries[0]?.idx).toBe(0);
  });
});
