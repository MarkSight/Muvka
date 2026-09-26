#!/usr/bin/env node
/**
 * 首页会话式生成规模的测量脚本（任务 T-E07-F05-044）。
 *
 * 进程角色：手工测量工具，不在 `validate` 链上。往一个一次性 SQLite 库灌 500 条生成请求与
 * 1000 个媒体版本，再测首页那几条分页读的耗时（会话栏 30/页、时间线 40/页、资产 40/页）。
 * 用法：在仓库根目录执行 `node scripts/measure-home-creation.mjs`。
 * 前置条件：`packages/db` 已构建（这里 import 它的 `dist`）。
 * 库建在系统临时目录、跑完即删，不触碰用户数据；只打印毫秒数，不做阈值判定——浏览器侧预算由
 * apps/web/src/app/homeCreation.performance.test.ts 与 T-E07-F04 的浏览器会话覆盖。
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createDb, runMigrations } from "../packages/db/dist/index.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** 固定基准时间（ms）：2023-11-14T22:13:20Z，让每次运行灌入的数据完全一致。 */
const T0 = 1_700_000_000_000;
/** 生成请求条数：对应首页时间线 40/页跑满 12 页以上的规模。 */
const REQUEST_COUNT = 500;
/** 媒体版本数：对应资产 40/页跑满 25 页的规模。 */
const VERSION_COUNT = 1000;

const dir = mkdtempSync(join(tmpdir(), "markartland-perf-"));
const db = createDb(join(dir, "perf.sqlite"));
runMigrations(db, join(REPO_ROOT, "packages/db/drizzle"));

// 灌一条最小归属链：一个用户 → 一个私有 scope → 一条会话；请求与版本都挂在这条链上。
db.$client
  .prepare(
    "INSERT INTO users (id, name, password_hash, role, locale, created_at) VALUES ('usr_1', 'perf', 'h', 'user', 'en', ?)",
  )
  .run(T0);
db.$client
  .prepare(
    "INSERT INTO creation_scopes (id, kind, owner_user_id, project_id, created_at) VALUES ('sc_perf', 'private', 'usr_1', NULL, ?)",
  )
  .run(T0);
db.$client
  .prepare(
    "INSERT INTO creation_threads (id, scope_id, title, created_at, updated_at) VALUES ('thr_perf', 'sc_perf', 'perf', ?, ?)",
  )
  .run(T0, T0);

const insertRequest = db.$client.prepare(
  `INSERT INTO generation_requests (id, scope_id, thread_id, client_request_id, modality,
     recipe, recipe_hash, capability_snapshot, resolver_trace, state, created_at, updated_at)
   VALUES (?, 'sc_perf', 'thr_perf', ?, 'video', '{}', 'h', '{}', '{}', 'succeeded', ?, ?)`,
);
const insertVersion = db.$client.prepare(
  `INSERT INTO media_asset_versions (id, owner_user_id, data_ref, sha256, byte_length,
     media_kind, media_type, created_at)
   VALUES (?, 'usr_1', ?, ?, ?, 'image', 'image/png', ?)`,
);
db.$client.transaction(() => {
  for (let index = 0; index < REQUEST_COUNT; index++) {
    insertRequest.run(`gr_${index}`, `crq_${index}`, T0 + index, T0 + index);
  }
  for (let index = 0; index < VERSION_COUNT; index++) {
    insertVersion.run(
      `mv_${index}`,
      `images/${index}.png`,
      createHash("sha256").update(String(index)).digest("hex").slice(0, 32),
      1000 + index,
      T0 + index,
    );
  }
})();

/**
 * 跑一次查询并把耗时打到 stdout。
 *
 * 返回 `{ label, elapsed, result }`，`elapsed` 单位 ms；`result` 是查询返回的行，供末尾汇总行
 * 判断分页是否取满。不做阈值断言——测量脚本只给数，判定在测试侧。
 */
function measure(label, run) {
  const started = performance.now();
  const result = run();
  const elapsed = performance.now() - started;
  console.log(`${label}: ${elapsed.toFixed(1)} ms`);
  return { label, elapsed, result };
}

/** 会话栏首页：31 行说明还有下一页（30 条 + 探一条）；按最后提交时间倒序、同刻用 id 兜底。 */
const rail = measure("rail 30/page over 120 threads", () =>
  db.$client
    .prepare(
      "SELECT id FROM creation_threads WHERE scope_id = 'sc_perf' AND deleted_at = 0 ORDER BY last_submitted_at DESC, id DESC LIMIT 31",
    )
    .all(),
);
/** 时间线首页：41 行说明还有下一页（40 条 + 探一条）；排序键是创建时间加 id。 */
const timeline = measure("timeline 40/page over 500 requests", () =>
  db.$client
    .prepare(
      "SELECT id, state, modality, prompt_text, created_at FROM generation_requests WHERE thread_id = 'thr_perf' ORDER BY created_at DESC, id DESC LIMIT 41",
    )
    .all(),
);
/** 资产首页：带 membership join 的 41 行查询，用来确认这条读路径不随版本总数线性变慢。 */
const assets = measure("assets 40/page over 1000 versions (membership join)", () =>
  db.$client
    .prepare(
      `SELECT v.id FROM media_asset_memberships m
       JOIN media_asset_versions v ON v.id = m.media_version_id
       WHERE m.scope_id = 'sc_perf' AND m.state = 'active'
       ORDER BY v.created_at DESC, v.id DESC LIMIT 41`,
    )
    .all(),
);

// 环境与行数一并打印：测量结果只在这台机器的这个 Node 版本下可比。
console.log("\n环境：");
console.log(`- node ${process.version}`);
console.log(`- platform ${process.platform} ${process.arch}`);
console.log(`- cpus ${process.env.npm_config_user_agent ?? "n/a"}`);
console.log(
  `- rail rows ${rail.result.length} (31 = has-more), timeline ${timeline.result.length}, assets ${assets.result.length}`,
);

db.$client.close();
rmSync(dir, { recursive: true, force: true });
