import type { MarkArtLandDb } from "./client.js";

/**
 * Add the revision head and review annotation storage to databases created
 * before the feature existed. This repository supports squashed historical
 * migration journals, so the compatibility migration is intentionally
 * idempotent and is invoked after the bundled Drizzle migrations.
 */
export function ensureRevisionReviewSchema(db: MarkArtLandDb): void {
  db.$client.transaction(() => {
    db.$client.exec(`
      CREATE TABLE IF NOT EXISTS episode_revision_heads (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        episode_id TEXT NOT NULL REFERENCES script_episodes(id),
        version INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS episode_revision_heads_episode_unique
        ON episode_revision_heads(project_id, episode_id);
      CREATE INDEX IF NOT EXISTS episode_revision_heads_project_idx
        ON episode_revision_heads(project_id);

      CREATE TABLE IF NOT EXISTS review_annotations (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        actor TEXT NOT NULL,
        source TEXT NOT NULL,
        snapshot_version INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_annotations_project_status_idx
        ON review_annotations(project_id, status, updated_at);
      CREATE INDEX IF NOT EXISTS review_annotations_target_idx
        ON review_annotations(project_id, target_kind, target_id);
    `);
  })();
}
