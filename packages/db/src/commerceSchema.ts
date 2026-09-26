/**
 * 积分账本与套餐表的兼容建表钩子（2026-09-11-api-billing-roles D-001～D-010）。
 *
 * 每次启动都会跑：只做 `CREATE TABLE IF NOT EXISTS` 与补列，不改动既有行。
 * 凭证只追加不修改——纠错写反向凭证，当前余额由凭证聚合得出。
 */
import type { MarkArtLandDb } from "./client.js";

/**
 * 补齐账本与套餐结构；启动时可重复调用。
 *
 * 额外为旧库补 `video_candidates.billing_reference`：恢复流程要靠它找到已提交视频任务
 * 当初预占的计费引用，重新生成时才能复用同一引用而不是二次扣费。
 */
export function ensureCommerceSchema(db: MarkArtLandDb) {
  db.$client.transaction(() => {
    db.$client.exec(`
      CREATE TABLE IF NOT EXISTS credit_ledger (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, delta INTEGER NOT NULL,
        kind TEXT NOT NULL, reference TEXT NOT NULL UNIQUE, actor_id TEXT,
        reason TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL,
        CHECK(typeof(delta) = 'integer')
      );
      CREATE INDEX IF NOT EXISTS credit_ledger_user ON credit_ledger(user_id, created_at);
      CREATE TRIGGER IF NOT EXISTS credit_ledger_no_update BEFORE UPDATE ON credit_ledger
        BEGIN SELECT RAISE(ABORT, 'immutable_credit_ledger'); END;
      CREATE TRIGGER IF NOT EXISTS credit_ledger_no_delete BEFORE DELETE ON credit_ledger
        BEGIN SELECT RAISE(ABORT, 'immutable_credit_ledger'); END;
      CREATE TABLE IF NOT EXISTS account_plans (
        user_id TEXT PRIMARY KEY, tier TEXT NOT NULL DEFAULT 'free', expires_at INTEGER, updated_at INTEGER NOT NULL
      );
    `);
    // 两个触发器把「只追加」写进库层：UPDATE/DELETE 直接 ABORT，纠错只能追加反向凭证。
    // reference 上的 UNIQUE 是幂等键，同一计费引用重放不会重复记账。
    // 补列只在旧库缺少该列时执行；已有行保持 NULL，不做回填。
    const candidateColumns = db.$client.prepare("PRAGMA table_info(video_candidates)").all() as {
      name: string;
    }[];
    if (
      candidateColumns.length > 0 &&
      !candidateColumns.some((c) => c.name === "billing_reference")
    ) {
      db.$client.exec("ALTER TABLE video_candidates ADD COLUMN billing_reference TEXT");
    }
  })();
}
