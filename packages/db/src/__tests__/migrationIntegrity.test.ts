import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it } from "vitest";
import { type MuvkaDb, createDb, ensureSecuritySchema, projects, runMigrations } from "../index.js";
import {
  ensureOperationNodeSchema,
  ensurePersonalProviderSchema,
  ensureProductionRunSchema,
} from "../migrations.js";

/**
 * 迁移完整性守护（20260706-schema压平与迁移基线化）。
 *
 * 压平后的铁律：迁移目录必须自洽——journal ↔ .sql 文件 ↔ meta snapshot 三者
 * 一一对应，无孤儿文件、无重复 idx 前缀。此前 `0014_dapper_archangel.sql`
 * 曾以未登记 journal 的孤儿身份（且与 0013 逐字节重复）躺在目录里，drizzle
 * regenerate 反复把 video_candidates 重新 diff 进来。这个 tripwire 保证
 * `drizzle-kit generate` 手滑再长出孤儿/重复迁移时 CI 立刻报红。
 *
 * 为何用文件清单与文本断言而非运行时断言：孤儿 `.sql`、重复的 NNNN 前缀、
 * 缺 snapshot 都属于「仓库里多了或少了文件」的状态，只有列目录、读
 * `_journal.json`、按 sha256 比对 `.sql` 内容才看得见；干净库上跑一遍 `migrate()`
 * 不会因为目录里多出一个未登记的迁移文件而失败。
 *
 * 守护的契约：`packages/db/drizzle/` 下 journal 条目、`.sql` 与
 * `meta/*_snapshot.json` 一一对应且 idx 前缀唯一；baseline 单独建齐全部业务表；
 * 旧库（兼容钩子先建表、少登记迁移、18 条或 14 条旧迁移记录）经 `runMigrations`
 * 调和后不重建表、不丢既有行，且调和幂等。
 * 来源：20260706-schema压平与迁移基线化、20260708-server_error-旧库迁移不兼容、
 * 2026-07-28-旧数据读取兼容回归（见 docs/fixlog/），以及 D-022。
 * 对被扫描文件的要求：本测试只读 `packages/db/drizzle/**`，该目录是冻结文件
 * （D-011），任何情况下不加注释、不改字节；新增迁移一律按 `drizzle-kit generate`
 * 输出原样提交。
 */
const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));
const temporaryFolders: string[] = [];

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}

function loadJournal(): Journal {
  return JSON.parse(readFileSync(`${drizzleDir}/meta/_journal.json`, "utf8"));
}

function migrationsBefore(tagSuffix: string): string {
  const folder = mkdtempSync(join(tmpdir(), "muvka-migration-fixture-"));
  temporaryFolders.push(folder);
  mkdirSync(join(folder, "meta"));
  const journal = loadJournal();
  const target = journal.entries.find((entry) => entry.tag.endsWith(tagSuffix));
  if (!target) throw new Error(`Migration ending in ${tagSuffix} is missing from the journal`);
  const entries = journal.entries.filter((entry) => entry.idx < target.idx);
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
  for (const folder of temporaryFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/**
 * 数出 `table` 上「唯一且列集合恰好等于 `columns`」的索引个数，列顺序不计。
 *
 * 内联 UNIQUE 约束在 SQLite 里落地为自动索引，所以「键已被约束覆盖、却又补了第二个
 * 具名索引」的调和会在这里显示成 2 而不是 1——这正是 0009 调和必须避开的重复唯一约束。
 */
function uniqueIndexCount(db: MuvkaDb, table: string, columns: readonly string[]): number {
  const indexes = db.$client.prepare(`PRAGMA index_list("${table}")`).all() as Array<{
    name: string;
    unique: number;
  }>;
  return indexes.filter((index) => {
    if (index.unique !== 1) return false;
    const indexedColumns = db.$client.prepare(`PRAGMA index_info("${index.name}")`).all() as Array<{
      name: string;
      seqno: number;
    }>;
    return (
      indexedColumns.length === columns.length &&
      indexedColumns
        .sort((left, right) => left.seqno - right.seqno)
        .every((candidate, position) => candidate.name === columns[position])
    );
  }).length;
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
    expect(journal.entries.filter((entry) => entry.idx === 11)).toHaveLength(1);
    expect(journal.entries[11]?.tag).toBe("0011_windy_old_lace");
  });

  it("idx 前缀唯一：不存在两个迁移共享同一 NNNN 编号（防重复迁移复发）", () => {
    const prefixes = sqlFiles.map((f) => f.slice(0, 4));
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it("压平后只有一个 baseline，并按序登记 promo、镜头控制、资产柜、continuity、用户绑定连接、召回/交付质量、走位、个人供应商定义与素材冻结快照迁移", () => {
    // 20260814-rescue-c17dd7d: 0002_delivery_quality（原孤儿分支的 idx 2，与 main
    // 当时的 0002_condemned_dakota_north 冲突）已重新以 drizzle-kit 增量生成的迁移
    // 落回主干序列尾部（在 0005_provider_user_scope 之后的 idx 6），不再抢占既有 idx。
    // 20260826: idx 7 追加 storyboards.blocking（多模态创作工作台对标优化 D-002）。
    // 20260905: idx 8 追加 assets/derived_assets/storyboards.prompt_status（提示词生成
    // 与媒体生成原子化，见 docs/designs/2026-09-05-提示词生成与媒体生成原子化.md）。
    // 20260912: idx 9 补跑迟到的 db generate——视听创作方案（ON 操作节点图）落地时
    // 遗漏了这一步，schema.ts 早已声明 operation_edges/operation_node_revisions/
    // production_runs 等表，迁移目录却从未追上；一并带上 legacy_only 列与
    // media_candidates.has_native_audio 等派生列。
    // 20260912: idx 10 落地首页会话式生成与项目选择——creation_scopes/
    // creation_threads/media_asset_versions/media_asset_memberships 与
    // generation_requests/inputs/attempts/outputs/events 血缘五表。
    // tasks/media_candidates.scope_id 投影合并进 idx 10，避免同一未发布能力
    // 产生第二份九千行 schema snapshot（D-022，projectId 兼容列保留）。
    // 20260922: idx 11 落地个人供应商定义存储（personal_provider_definitions，
    // 2026-09-21 API 连接分类与个人供应商设计 D-006/D-010）。该迁移的语句一律写成
    // IF NOT EXISTS 并与 ensurePersonalProviderSchema 兼容钩子共存，避免旧版本
    // 兼容钩子先建表后迁移再跑一次时「表已存在」撞车（D-022，见下方 regression）。
    // 同时为 media_candidates 增加 nullable 冻结输入快照与 fingerprint；不回填内容、不选择候选。
    // 20260925: idx 12 为 media_asset_versions 增加 nullable display_name（上传
    // 原始文件名，@ 参考菜单显示图片名与缩略图）；reconcile 里按列存在性幂等
    // 重放并登记，见 migrate.ts 的 idx 12 块。
    // 20261009: idx 13 为 script_episodes 增加 nullable continuity_ack（连贯性
    // 确认记忆，docs/designs/2026-10-09-连贯性确认记忆与自动修复.md D-01）。
    // 20261012: idx 14 为 projects 增加 nullable narration_voice_id（项目级旁白音色，
    // docs/designs/2026-10-12-成片质量审计与配音架构调整.md D-303/U4）。
    // 文件名由 drizzle-kit 随机生成，断言只锁数字前缀，不锁具体名字。
    // 20261012: idx 15 为 assets 增加 nullable sheet_confirmed_image_path（角色设定板人工确认门，
    // U2），并把存量角色资产的当前图一次性标为已确认。
    // 20261012: idx 16 新增 voice_profiles / sound_library_entries / project_sound_choices。
    // 20261012: idx 17 把 projects.narration_voice_id 改名为 narrator_voice_profile_id，删除
    // audio_bindings 与 assets.voice_id，assets 增 voice_profile_id / voice_locked_at。
    // 20261012: idx 18 新建 delivery_compilations / delivery_compilation_members（全片合集）。
    // 20261105: idx 19 能力升级三期单条迁移（候选血缘 / 拉片 / Agent 排队 / 试生成等新表新列，
    // 末尾追加视频候选失败终态 recovered -> ignored 的数据迁移），见 docs/designs/2026-11-05-*.md。
    expect(sqlFiles).toHaveLength(21);
    expect(journal.entries).toHaveLength(21);
    expect(journal.entries.map((entry) => entry.idx)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]);
    expect(journal.entries.map((entry) => entry.tag)).toEqual([
      "0000_baseline",
      "0001_promo_pipeline",
      journal.entries[2]!.tag,
      journal.entries[3]!.tag,
      "0004_continuity",
      "0005_provider_user_scope",
      journal.entries[6]!.tag,
      journal.entries[7]!.tag,
      journal.entries[8]!.tag,
      journal.entries[9]!.tag,
      journal.entries[10]!.tag,
      journal.entries[11]!.tag,
      journal.entries[12]!.tag,
      journal.entries[13]!.tag,
      journal.entries[14]!.tag,
      journal.entries[15]!.tag,
      journal.entries[16]!.tag,
      journal.entries[17]!.tag,
      journal.entries[18]!.tag,
      "0019_capability_upgrade_wave",
      "0020_dialogue_audio_source",
    ]);
    expect(journal.entries[2]?.tag).toMatch(/^0002_/);
    expect(journal.entries[3]?.tag).toMatch(/^0003_/);
    expect(journal.entries[6]?.tag).toMatch(/^0006_/);
    expect(journal.entries[7]?.tag).toMatch(/^0007_/);
    expect(journal.entries[8]?.tag).toMatch(/^0008_/);
    expect(journal.entries[9]?.tag).toMatch(/^0009_/);
    expect(journal.entries[10]?.tag).toMatch(/^0010_/);
    expect(journal.entries[11]?.tag).toMatch(/^0011_/);
    expect(journal.entries[12]?.tag).toMatch(/^0012_/);
    expect(journal.entries[13]?.tag).toMatch(/^0013_/);
    expect(journal.entries[14]?.tag).toMatch(/^0014_/);
    expect(journal.entries[15]?.tag).toMatch(/^0015_/);
    expect(journal.entries[16]?.tag).toMatch(/^0016_/);
    expect(journal.entries[17]?.tag).toMatch(/^0017_/);
    expect(journal.entries[18]?.tag).toMatch(/^0018_/);
    expect(journal.entries[19]?.tag).toMatch(/^0019_/);
  });

  it("adds nullable image candidate snapshot fields without rewriting legacy rows", () => {
    const db = createDb(":memory:");
    const previousMigrations = migrationsBefore("_windy_old_lace");
    migrate(db, { migrationsFolder: previousMigrations });
    db.$client
      .prepare(
        `INSERT INTO media_candidates (
          id, project_id, target_kind, target_id, media_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run("legacy-image", "legacy-project", "asset", "asset-1", "image", 7);

    expect(
      (db.$client.prepare("PRAGMA table_info(media_candidates)").all() as { name: string }[]).map(
        (column) => column.name,
      ),
    ).not.toContain("generation_snapshot_ref");

    runMigrations(db, drizzleDir);
    const columns = (
      db.$client.prepare("PRAGMA table_info(media_candidates)").all() as { name: string }[]
    ).map((column) => column.name);
    expect(columns).toEqual(
      expect.arrayContaining(["generation_snapshot_ref", "input_fingerprint"]),
    );
    expect(
      db.$client
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("personal_provider_definitions"),
    ).toBeDefined();
    expect(
      db.$client
        .prepare(
          `SELECT generation_snapshot_ref, input_fingerprint, selected, file_path
           FROM media_candidates WHERE id = ?`,
        )
        .get("legacy-image"),
    ).toEqual({
      generation_snapshot_ref: null,
      input_fingerprint: null,
      selected: 0,
      file_path: null,
    });
    expect(() => runMigrations(db, drizzleDir)).not.toThrow();
  });

  it("reconciles pre-existing frozen columns without skipping the combined provider migration", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsBefore("_windy_old_lace"));
    db.$client.exec(`
      ALTER TABLE media_candidates ADD COLUMN generation_snapshot_ref TEXT;
    `);

    expect(() => runMigrations(db, drizzleDir)).not.toThrow();
    expect(
      db.$client
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get("personal_provider_definitions"),
    ).toBeDefined();
    const migration = journal.entries.find((entry) => entry.idx === 11)!;
    const migrationHash = createHash("sha256")
      .update(readFileSync(join(drizzleDir, `${migration.tag}.sql`), "utf8"))
      .digest("hex");
    expect(
      db.$client.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(migrationHash),
    ).toBeDefined();
    db.$client.close();
  });

  it("promo pipeline schema includes nullable fallback columns and one project-scoped batch table", () => {
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    const columns = (table: string) =>
      (db.$client.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
        (column) => column.name,
      );

    expect(columns("projects")).toEqual(expect.arrayContaining(["promo_purpose"]));
    expect(columns("assets")).toEqual(expect.arrayContaining(["sheet_kind", "structured"]));
    expect(columns("video_tracks")).toEqual(expect.arrayContaining(["aspect_ratio", "resolution"]));
    expect(columns("video_candidates")).toEqual(
      expect.arrayContaining(["origin", "source_candidate_id", "source_track_id"]),
    );
    expect(columns("video_track_references")).toEqual(
      expect.arrayContaining(["hold_sec", "segment_note"]),
    );
    expect(columns("promo_batch_runs")).toEqual(
      expect.arrayContaining([
        "id",
        "project_id",
        "name",
        "params",
        "state",
        "stop_requested",
        "created_at",
        "updated_at",
      ]),
    );
    expect(
      db.$client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'promo_batch_runs_project_idx'",
        )
        .get(),
    ).toBeDefined();
  });

  it("adds task execution lease columns idempotently to the baseline schema", () => {
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    const columns = db.$client.prepare("PRAGMA table_info(tasks)").all() as { name: string }[];
    expect(columns.map((column) => column.name)).toEqual(
      expect.arrayContaining(["worker_owner", "worker_heartbeat_at"]),
    );
    expect(() => runMigrations(db, join(__dirname, "..", "..", "drizzle"))).not.toThrow();
    expect(
      db.$client
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tasks_execution_lease_idx'",
        )
        .get(),
    ).toBeDefined();
  });

  it("regression: 兼容表先于 0009 存在时补齐结构并登记迁移而不重建旧表（2026-09-12）", () => {
    const db = createDb(":memory:");
    runMigrations(db, migrationsBefore("_big_gladiator"));
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at)
      VALUES ('legacy-user', 'legacy', 'hash', 'user', 'zh-CN', 1);
      INSERT INTO projects (id, user_id, name, created_at, updated_at)
      VALUES ('legacy-project', 'legacy-user', '旧项目', 2, 2);
    `);

    // 复现线上旧库状态：兼容钩子先建出 operation/production 系列表，
    // 那时 Drizzle 还不知道 0009 的存在。
    ensureProductionRunSchema(db);
    ensureOperationNodeSchema(db);
    db.$client.exec(`
      DROP INDEX operation_command_receipts_request_unique;
      CREATE UNIQUE INDEX legacy_operation_receipt_unique
        ON operation_command_receipts(project_id, request_id);
      DROP INDEX production_budget_events_event_key_unique;
      CREATE UNIQUE INDEX legacy_budget_event_unique
        ON production_budget_events(event_key);
    `);
    db.$client.exec(`
      INSERT INTO production_runs (
        id, project_id, scenario, plan_id, plan_revision, request_id,
        request_hash, created_at, updated_at
      ) VALUES (
        'legacy-run', 'legacy-project', 'comic_drama', 'legacy-plan', 1,
        'legacy-request', 'legacy-hash', 3, 3
      );
      INSERT INTO production_operations (
        id, project_id, run_id, operation_key, input_hash, updated_at
      ) VALUES (
        'legacy-operation', 'legacy-project', 'legacy-run', 'legacy-key',
        'legacy-input', 4
      );
      INSERT INTO workflow_definitions (
        id, project_id, label, created_at, updated_at
      ) VALUES ('legacy-workflow', 'legacy-project', '旧工作流', 5, 5);
      INSERT INTO operation_node_revisions (
        id, operation_id, workflow_id, project_id, revision, category, created_at
      ) VALUES (
        'legacy-node', 'legacy-operation', 'legacy-workflow', 'legacy-project',
        1, 'generation', 6
      );
      INSERT INTO operation_command_receipts (
        project_id, request_id, command, request_hash, result, created_at
      ) VALUES (
        'legacy-project', 'legacy-command', 'start', 'legacy-command-hash', '{}', 7
      );
    `);
    expect(() => runMigrations(db, drizzleDir)).not.toThrow();

    expect(
      db.$client.prepare("SELECT name FROM projects WHERE id = 'legacy-project'").pluck().get(),
    ).toBe("旧项目");
    for (const [table, column] of [
      ["operation_node_revisions", "legacy_only"],
      ["production_operations", "native_output_kind"],
      ["media_candidates", "has_native_audio"],
      ["video_candidates", "billing_reference"],
      ["video_tracks", "remote_job_id"],
    ] as const) {
      expect(
        db.$client
          .prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`)
          .get(column),
      ).toBeDefined();
    }
    const operationGraphEntry = loadJournal().entries.find((entry) => entry.idx === 9)!;
    const operationGraphHash = createHash("sha256")
      .update(readFileSync(join(drizzleDir, `${operationGraphEntry.tag}.sql`), "utf8"))
      .digest("hex");
    expect(
      db.$client
        .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
        .get(operationGraphHash),
    ).toBeDefined();
    expect(
      db.$client
        .prepare("SELECT label FROM workflow_definitions WHERE id = ?")
        .pluck()
        .get("legacy-workflow"),
    ).toBe("旧工作流");
    expect(
      db.$client
        .prepare("SELECT operation_key FROM production_operations WHERE id = ?")
        .pluck()
        .get("legacy-operation"),
    ).toBe("legacy-key");

    // 旧兼容表里的内联 UNIQUE 约束在 SQLite 中表现为自动索引。调和必须认出这些键，
    // 不得为同样的列再追加一个具名索引（否则同一唯一性约束会出现两份）。
    expect(uniqueIndexCount(db, "operation_command_receipts", ["project_id", "request_id"])).toBe(
      1,
    );
    expect(uniqueIndexCount(db, "production_budget_events", ["event_key"])).toBe(1);
    db.$client.close();
  });

  it("regression: 旧库先由兼容钩子建出 personal_provider_definitions 时补跑 0011 不重建表（2026-09-22）", () => {
    // D-022 旧库回填撞车：装着 ensurePersonalProviderSchema 的旧版本先在自己的
    // 库里建出该表，之后迁移目录才长出 0011。若 0011 的语句不带 IF NOT EXISTS，
    // drizzle migrate() 会在这里抛「table personal_provider_definitions already
    // exists」/「index ... already exists」，旧库启动直接 server_error。
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: migrationsBefore("_windy_old_lace") });
    db.$client.exec(`
      INSERT INTO users (id, name, password_hash, role, locale, created_at)
      VALUES ('legacy-user', 'legacy', 'hash', 'user', 'zh-CN', 1);
    `);
    // 旧版本的启动路径：兼容钩子建表并建好与 0011 同名的两个索引。
    ensurePersonalProviderSchema(db);
    db.$client
      .prepare(
        `INSERT INTO personal_provider_definitions
           (id, user_id, definition, capabilities, revision, request_id, created_at, updated_at)
         VALUES ('legacy-personal', 'legacy-user', '{}', '["text"]', 3, 'legacy-request', 4, 4)`,
      )
      .run();

    expect(() => runMigrations(db, drizzleDir)).not.toThrow();

    // 0011 是被真正登记为已应用，而不是靠"表已存在"错误被吞掉后留下未记账的迁移。
    const providerEntry = loadJournal().entries.find((entry) => entry.idx === 11)!;
    const providerHash = createHash("sha256")
      .update(readFileSync(join(drizzleDir, `${providerEntry.tag}.sql`), "utf8"))
      .digest("hex");
    expect(
      db.$client.prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?").get(providerHash),
    ).toBeDefined();
    // 既有行未被重建/改写；幂等重放后仍只有一份唯一索引。
    expect(
      db.$client
        .prepare(
          "SELECT definition, capabilities, revision FROM personal_provider_definitions WHERE id = 'legacy-personal'",
        )
        .get(),
    ).toEqual({ definition: "{}", capabilities: '["text"]', revision: 3 });
    expect(uniqueIndexCount(db, "personal_provider_definitions", ["user_id", "request_id"])).toBe(
      1,
    );
    expect(() => runMigrations(db, drizzleDir)).not.toThrow();
    db.$client.close();
  });

  it("旧 video_tracks 行升级后保留既有字段值，新增字段仍为空回退", () => {
    const db = createDb(":memory:");
    migrate(db, { migrationsFolder: migrationsBefore("_continuity") });
    db.$client
      .prepare(
        "INSERT INTO video_tracks (id, project_id, ord, prompt, reference_asset_ids, duration_sec, state, audio_asset_ids, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run("track_legacy", "project_legacy", 2, "旧提示词", '["asset_1"]', 5, "idle", "[]", 11, 12);
    const before = db.$client
      .prepare(
        "SELECT id, project_id, ord, prompt, reference_asset_ids, duration_sec, state, audio_asset_ids, created_at, updated_at FROM video_tracks WHERE id = ?",
      )
      .get("track_legacy");

    runMigrations(db, drizzleDir);

    const after = db.$client
      .prepare(
        "SELECT id, project_id, ord, prompt, reference_asset_ids, duration_sec, state, audio_asset_ids, created_at, updated_at, aspect_ratio, resolution FROM video_tracks WHERE id = ?",
      )
      .get("track_legacy") as Record<string, unknown>;
    expect(after).toMatchObject(before as Record<string, unknown>);
    expect(after.aspect_ratio).toBeNull();
    expect(after.resolution).toBeNull();
  });

  it("baseline 在全新空数据库上一步建成全部业务表", () => {
    // 20260706-schema 压平后，43 张表必须由 baseline 一次性建成。
    // tripwire：将来手滑拆分 baseline 或漏迁表会立刻在此暴露。
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    const tableNames = db.$client
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
      )
      .all() as { name: string }[];

    const required = [
      "agent_sessions",
      "approval_events",
      "auth_sessions",
      "assets",
      "chapter_events",
      "chapters",
      "character_bios",
      "comfy_api_files",
      "creative_memory",
      "derived_assets",
      "director_styles",
      "episode_outlines",
      "episode_production_workspaces",
      "genre_strategies",
      "image_flows",
      "media_candidates",
      "model_bindings",
      "novel_memory",
      "novels",
      "production_budget_events",
      "production_events",
      "production_operations",
      "production_runs",
    ];
    for (const name of required) {
      expect(tableNames.map((r) => r.name)).toContain(name);
    }
    expect(tableNames.length).toBeGreaterThanOrEqual(47);
  });

  it("approval_events 的 CHECK 约束在 baseline 中生效", () => {
    // baseline 把 status CHECK 约束直接建在表上。伪造状态必须被 SQLite 拒绝。
    // tripwire：若约束被后续迁移误删或改写，此测试立刻报红。
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    expect(() =>
      db.$client
        .prepare(
          "INSERT INTO approval_events (id, request_id, project_id, session_id, turn_id, tool_call_id, tool_name, tool_args_hash, status, expires_at, policy_version, signature, actor, created_at) VALUES ('evt_bad','req_bad','prj_1','ses_1','turn_1','call_1','tool','hash','bogus',2000,'pv','sig','system',1000)",
        )
        .run(),
    ).toThrow();
  });

  it("regression: 旧用户表补 role 时默认普通权限并保留既有账号", () => {
    const db = createDb(":memory:");
    db.$client.exec(
      "CREATE TABLE users (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, locale TEXT DEFAULT 'en' NOT NULL, created_at INTEGER NOT NULL)",
    );
    db.$client
      .prepare(
        "INSERT INTO users (id, name, password_hash, locale, created_at) VALUES ('usr_old', 'owner', 'hash', 'en', 1)",
      )
      .run();

    ensureSecuritySchema(db);
    ensureSecuritySchema(db);

    const row = db.$client.prepare("SELECT role FROM users WHERE id = 'usr_old'").get() as {
      role: string;
    };
    expect(row.role).toBe("user");
    const sessionTable = db.$client
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_sessions'")
      .get() as { name: string } | undefined;
    expect(sessionTable?.name).toBe("auth_sessions");
  });

  it("regression: 旧库（bb27384 压平前的 18 条迁移记录）调和不崩溃（20260708-server_error-旧库迁移不兼容）", () => {
    // 用户原话：「我现在打开后台还是server_error」
    // 根因：bb27384 把 20 迁移压平为单 baseline，旧库 __drizzle_migrations
    // 有 18 条记录，drizzle migrator 取 created_at 最大那条与 baseline
    // 的 folderMillis 比较，baseline 更大 → 尝试 CREATE TABLE → 表已存在
    // → 报错 → serverContext() 初始化抛 → 所有 API 返回 server_error。
    // 修复：runMigrations 前调和——旧库已有全部表时把 baseline hash 登记
    // 为已应用，让 drizzle 跳过。
    const db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "drizzle"));

    // 模拟旧库状态：删掉 baseline 记录，插入伪造的旧迁移记录（created_at 比 baseline 小）
    const journal = JSON.parse(readFileSync(`${drizzleDir}/meta/_journal.json`, "utf8")) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const baselineWhen = journal.entries[0]!.when;
    db.$client.exec("DELETE FROM __drizzle_migrations");
    for (let i = 0; i < 18; i++) {
      db.$client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(`legacy_hash_${i}`, baselineWhen - (18 - i) * 1000);
    }

    // 调和后再跑 runMigrations 不应抛
    expect(() => runMigrations(db, join(__dirname, "..", "..", "drizzle"))).not.toThrow();

    // baseline 被登记为已应用
    const baselineSql = readFileSync(`${drizzleDir}/0000_baseline.sql`, "utf8");
    const baselineHash = createHash("sha256").update(baselineSql).digest("hex");
    const row = db.$client
      .prepare("SELECT hash FROM __drizzle_migrations WHERE hash = ?")
      .get(baselineHash) as { hash: string } | undefined;
    expect(row?.hash).toBe(baselineHash);
  });

  it("regression: 旧库调和补齐 baseline 缺失的索引（含唯一索引），补不出的按旧表形状跳过（2026-09-26）", () => {
    // ensureLegacyBaselineTables 此前把 baseline 的索引语句全部滤掉：老库靠重放补出来的表
    // 没有任何索引，`onConflictDoNothing` 依赖的唯一约束落空，seed 每次启动重复写入。
    // 重放必须连索引一起补；唯一容忍的是老表缺索引引用列的 `no such column`（按旧表形状跳过）。
    const db = createDb(":memory:");
    db.$client.exec(`
      CREATE TABLE __drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash TEXT NOT NULL,
        created_at NUMERIC
      );
      CREATE TABLE users (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        locale TEXT NOT NULL DEFAULT 'en',
        created_at INTEGER NOT NULL
      );
      INSERT INTO users (id, name, password_hash, created_at) VALUES ('usr_legacy', 'legacy-owner', 'hash', 1);
      INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('legacy_hash', 1);
    `);

    expect(() => runMigrations(db, drizzleDir)).not.toThrow();
    // 幂等：重放两次不撞名、不重建。
    expect(() => runMigrations(db, drizzleDir)).not.toThrow();

    // 老表 users 的 name 列在：唯一索引补得回来（内联 UNIQUE 约束不算，正好一份具名索引）。
    expect(uniqueIndexCount(db, "users", ["name"])).toBe(1);
    // agent_sessions / auth_sessions 由重放补建：普通索引与唯一索引随表一起回来。
    for (const indexName of ["sessions_project_idx", "auth_sessions_token_hash_unique"]) {
      expect(
        db.$client
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get(indexName),
      ).toBeDefined();
    }
    db.$client.close();
  });

  it("regression: 14 条迁移的旧项目数据在当前版本仍可读取（2026-07-28-旧数据读取兼容回归）", () => {
    const db = createDb(":memory:");
    db.$client.exec(`
      CREATE TABLE __drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash TEXT NOT NULL,
        created_at NUMERIC
      );
      CREATE TABLE users (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        locale TEXT NOT NULL DEFAULT 'en',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        intro TEXT NOT NULL DEFAULT '',
        project_type TEXT NOT NULL DEFAULT 'comic_drama',
        art_style TEXT NOT NULL DEFAULT '',
        director_style_id TEXT,
        genre TEXT NOT NULL DEFAULT '',
        episode_count INTEGER NOT NULL DEFAULT 60,
        episode_duration_sec INTEGER NOT NULL DEFAULT 90,
        video_ratio TEXT NOT NULL DEFAULT '9:16',
        image_quality TEXT NOT NULL DEFAULT '720p',
        default_text_model TEXT,
        default_image_model TEXT,
        default_video_model TEXT,
        default_tts_model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE agent_sessions (id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE video_candidates (
        id TEXT PRIMARY KEY NOT NULL,
        state TEXT NOT NULL
      );
      INSERT INTO users (id, name, password_hash, locale, created_at)
        VALUES ('usr_legacy', 'legacy-owner', 'hash', 'zh-CN', 1);
      INSERT INTO projects (
        id, user_id, name, intro, project_type, art_style, genre,
        episode_count, episode_duration_sec, video_ratio, image_quality,
        created_at, updated_at
      ) VALUES (
        'prj_legacy', 'usr_legacy', '保留下来的旧项目', '旧数据简介',
        'comic_drama', 'ink', 'fantasy', 12, 90, '9:16', '720p', 1, 2
      );
    `);

    const journal = loadJournal();
    const baselineWhen = journal.entries[0]!.when;
    for (let i = 0; i < 14; i++) {
      db.$client
        .prepare("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)")
        .run(`legacy_hash_${i}`, baselineWhen - (14 - i) * 1000);
    }

    expect(() => runMigrations(db, drizzleDir)).not.toThrow();
    expect(() => runMigrations(db, drizzleDir)).not.toThrow();

    const project = db
      .select()
      .from(projects)
      .all()
      .find((row) => row.id === "prj_legacy");
    expect(project).toMatchObject({
      id: "prj_legacy",
      userId: "usr_legacy",
      promoPurpose: "ua_creative",
      name: "保留下来的旧项目",
      intro: "旧数据简介",
      deletedAt: 0,
      purgeMediaKinds: [],
    });

    const candidateColumns = db.$client.prepare("PRAGMA table_info(video_candidates)").all() as {
      name: string;
    }[];
    expect(candidateColumns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        "task_id",
        "remote_provider_id",
        "remote_model",
        "remote_state",
        "recovery_state",
        "remote_submitted_at",
        "last_polled_at",
        "recover_after",
        "input_fingerprint",
      ]),
    );

    const requiredTables = [
      "approval_events",
      "auth_sessions",
      "provider_file_references",
      "provider_skill_references",
      "scenario_configs",
      "skill_routes",
    ];
    for (const table of requiredTables) {
      expect(
        db.$client
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table),
      ).toBeDefined();
    }
  });
});
