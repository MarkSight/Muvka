/**
 * 一次性收敛脚本（2026-10-04）：把两条卡在 `polling` 非终态的 Hailuo creation attempt
 * 重新入队，让新代码的 worker 走「有回执只恢复轮询」分支，按厂商真实结果收敛。
 *
 * 背景见 docs/fixlog/2026-10-04-generation-hailuo-inline-and-poll.md。
 * 前置条件：4520 已在包含本轮修复的构建上重启（跑早了：旧代码会再烧一轮 8 分钟轮询然后
 * 任务再次 failed，attempt 原样不动，无害但无效）。
 * 幂等：同 payload 已有 pending/running 任务时跳过；attempt 已终态时跳过。
 * 用法：node scripts/oneoff-recover-hailuo-20261004.mjs
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const DB_PATH = `${process.env.USERPROFILE}\\.markartland\\markartland.sqlite`;
const ATTEMPT_IDS = ["gat_d145e114873f43409bd2", "gat_d012992c3847460ab419"];

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

const randomId = () =>
  `tsk_${Array.from({ length: 20 }, () => Math.floor(Math.random() * 16).toString(16)).join("")}`;

const insert = db.transaction(() => {
  const created = [];
  for (const attemptId of ATTEMPT_IDS) {
    const attempt = db
      .prepare("SELECT state FROM generation_attempts WHERE id = ?")
      .get(attemptId);
    if (!attempt) {
      console.log(`skip ${attemptId}: attempt row missing`);
      continue;
    }
    if (["succeeded", "failed", "cancelled"].includes(attempt.state)) {
      console.log(`skip ${attemptId}: attempt already ${attempt.state}`);
      continue;
    }
    const stale = db
      .prepare(
        "SELECT id, state FROM tasks WHERE type = 'creation_generation' AND json_extract(payload, '$.attemptId') = ? AND state IN ('pending','running')",
      )
      .get(attemptId);
    if (stale) {
      console.log(`skip ${attemptId}: task ${stale.id} already ${stale.state}`);
      continue;
    }
    const source = db
      .prepare(
        "SELECT project_id, type, related_object, model, description, payload, scope_id, max_retries FROM tasks WHERE json_extract(payload, '$.attemptId') = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(attemptId);
    if (!source) {
      console.log(`skip ${attemptId}: no prior task row found`);
      continue;
    }
    const id = randomId();
    db.prepare(
      "INSERT INTO tasks (id, project_id, type, related_object, model, description, state, start_time, end_time, failure_reason, retry_count, max_retries, payload, created_at, scope_id, worker_owner, worker_heartbeat_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, 0, ?, ?, ?, ?, NULL, NULL)",
    ).run(
      id,
      source.project_id,
      source.type,
      source.related_object,
      source.model,
      source.description,
      source.max_retries,
      source.payload,
      Date.now(),
      source.scope_id,
    );
    created.push(`${id} -> attempt ${attemptId}`);
  }
  return created;
});

const created = insert();
for (const line of created) console.log(`enqueued ${line}`);
console.log(created.length ? `${created.length} task(s) enqueued` : "nothing to do");
db.close();
