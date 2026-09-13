#!/usr/bin/env node
/**
 * Creation-home scale measurement (首页会话式生成与项目选择 T-E07-F05-044).
 *
 * Seeds a disposable SQLite database with 500 generation requests and 1000
 * media versions, then measures the paginated reads the home page performs
 * (rail 30/page, timeline 40/page, assets 40/page). Run from the repo root:
 *
 *   node scripts/measure-home-creation.mjs
 *
 * The database is created in a temp directory and deleted afterwards; no
 * user data is touched. Browser-side budgets are covered by the vitest
 * harness in apps/web/src/app/homeCreation.performance.test.ts and the
 * T-E07-F04 browser session.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createDb, runMigrations } from "../packages/db/dist/index.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const T0 = 1_700_000_000_000;
const REQUEST_COUNT = 500;
const VERSION_COUNT = 1000;

const dir = mkdtempSync(join(tmpdir(), "markartland-perf-"));
const db = createDb(join(dir, "perf.sqlite"));
runMigrations(db, join(REPO_ROOT, "packages/db/drizzle"));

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

function measure(label, run) {
  const started = performance.now();
  const result = run();
  const elapsed = performance.now() - started;
  console.log(`${label}: ${elapsed.toFixed(1)} ms`);
  return { label, elapsed, result };
}

const rail = measure("rail 30/page over 120 threads", () =>
  db.$client
    .prepare(
      "SELECT id FROM creation_threads WHERE scope_id = 'sc_perf' AND deleted_at = 0 ORDER BY last_submitted_at DESC, id DESC LIMIT 31",
    )
    .all(),
);
const timeline = measure("timeline 40/page over 500 requests", () =>
  db.$client
    .prepare(
      "SELECT id, state, modality, prompt_text, created_at FROM generation_requests WHERE thread_id = 'thr_perf' ORDER BY created_at DESC, id DESC LIMIT 41",
    )
    .all(),
);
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

console.log("\n环境：");
console.log(`- node ${process.version}`);
console.log(`- platform ${process.platform} ${process.arch}`);
console.log(`- cpus ${process.env.npm_config_user_agent ?? "n/a"}`);
console.log(
  `- rail rows ${rail.result.length} (31 = has-more), timeline ${timeline.result.length}, assets ${assets.result.length}`,
);

db.$client.close();
rmSync(dir, { recursive: true, force: true });
