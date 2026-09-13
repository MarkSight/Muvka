import type { MarkArtLandDb } from "./client.js";

/** Additive, restart-safe. Historical supplier usage never becomes a charge. */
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
    // Recovery must be able to find the ORIGINAL billing quote of a submitted
    // video job even after a restart, so each candidate carries the idempotent
    // billing reference its dispatch reserved under (D-008).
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
