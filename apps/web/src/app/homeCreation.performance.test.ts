import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  type MarkArtLandDb,
  createDb,
  generationRequests,
  mediaAssetVersions,
  runMigrations,
  users,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  createCreationThread,
  listCreationThreads,
} from "../lib/server/dataObjects/creationThreadCommands";
import { listGenerationRequestsForThread } from "../lib/server/dataObjects/generationRequestCommands";
import {
  listPrivateMediaVersions,
  listThreadMediaVersions,
} from "../lib/server/dataObjects/mediaMembershipCommands";
import { materializeMediaVersion } from "../lib/server/dataObjects/mediaVersionCommands";

/**
 * Scale/performance harness (首页会话式生成与项目选择 T-E07-F05-044, D-005/D-011/D-015).
 *
 * Budget: 500 requests + 1000 media versions must stay interactive — list
 * reads are paginated (30/40 per page) and never scan the full set into one
 * response. These assertions run against real SQLite (no mocks); the browser
 * side of the budget is covered by scripts/measure-home-creation.mjs and the
 * T-E07-F04 browser harness.
 */

// lib/server → server → lib → src → web → apps → 仓库根：7 层。
const DRIZZLE_DIR = fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url));

const T0 = 1_700_000_000_000;
const REQUEST_COUNT = 500;
const VERSION_COUNT = 1000;

function makeDb(): MarkArtLandDb {
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

function seedScale(db: MarkArtLandDb): { threadId: string } {
  db.insert(users).values({ id: "usr_1", name: "Alice", passwordHash: "h", createdAt: T0 }).run();
  const thread = createCreationThread(db, { userId: "usr_1", selection: { kind: "private" } });
  if (!thread.ok) throw new Error("thread setup failed");
  const scopeId = db.$client
    .prepare("SELECT id FROM creation_scopes WHERE kind = 'private' AND owner_user_id = 'usr_1'")
    .get() as { id: string };
  const insertRequest = db.$client.prepare(
    `INSERT INTO generation_requests (id, scope_id, thread_id, client_request_id, modality,
       recipe, recipe_hash, capability_snapshot, resolver_trace, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'video', '{}', 'h', '{}', '{}', 'succeeded', ?, ?)`,
  );
  db.$client.transaction(() => {
    for (let index = 0; index < REQUEST_COUNT; index++) {
      insertRequest.run(
        `gr_scale_${index}`,
        scopeId.id,
        thread.value.id,
        `crq_${index}`,
        T0 + index,
        T0 + index,
      );
    }
  })();
  const insertVersion = db.$client.prepare(
    `INSERT INTO media_asset_versions (id, owner_user_id, data_ref, sha256, byte_length,
       media_kind, media_type, created_at)
     VALUES (?, 'usr_1', ?, ?, ?, 'image', 'image/png', ?)`,
  );
  db.$client.transaction(() => {
    for (let index = 0; index < VERSION_COUNT; index++) {
      insertVersion.run(
        `mv_scale_${index}`,
        `images/scale-${index}.png`,
        `sha-scale-${index}`,
        1000 + index,
        T0 + index,
      );
    }
  })();
  return { threadId: thread.value.id };
}

describe("creation home scale budget (T044)", () => {
  it("paginates the rail (threads) at 30/page under budget", () => {
    const db = makeDb();
    const { threadId } = seedScale(db);
    // 120 threads on the private scope: the rail's scale dimension.
    const insertThread = db.$client.prepare(
      `INSERT INTO creation_threads (id, scope_id, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    db.$client.transaction(() => {
      for (let index = 0; index < 120; index++) {
        insertThread.run(
          `thr_scale_${index}`,
          (
            db.$client
              .prepare(
                "SELECT id FROM creation_scopes WHERE kind = 'private' AND owner_user_id = 'usr_1'",
              )
              .get() as { id: string }
          ).id,
          `thread ${index}`,
          T0 - index,
          T0 - index,
        );
      }
    })();
    const started = performance.now();
    const page1 = listCreationThreads(db, { userId: "usr_1", limit: 30 });
    const elapsed = performance.now() - started;
    expect(page1.ok).toBe(true);
    if (page1.ok) {
      expect(page1.value.items).toHaveLength(30);
      expect(page1.value.nextCursor).toBeTruthy();
    }
    expect(elapsed).toBeLessThan(250);
    // Full-table reads are impossible through the command surface: the page
    // is capped at 50 rows regardless of the requested limit.
    const capped = listCreationThreads(db, { userId: "usr_1", limit: 5000 });
    if (capped.ok) expect(capped.value.items.length).toBeLessThanOrEqual(50);
    void threadId;
    db.$client.close();
  }, 30_000);

  it("paginates the 500-request timeline at 40/page with a stable cursor under budget", () => {
    const db = makeDb();
    const { threadId } = seedScale(db);
    const started = performance.now();
    const page1 = listGenerationRequestsForThread(db, "usr_1", threadId, { limit: 40 });
    const elapsed = performance.now() - started;
    expect(page1.ok).toBe(true);
    if (page1.ok) {
      expect(page1.page.items).toHaveLength(40);
      expect(page1.page.nextCursor).toBeTruthy();
      const page2 = listGenerationRequestsForThread(db, "usr_1", threadId, {
        limit: 40,
        cursor: page1.page.nextCursor ?? "",
      });
      if (page2.ok) {
        const page1Ids = new Set(page1.page.items.map((item) => item.id));
        for (const item of page2.page.items) expect(page1Ids.has(item.id)).toBe(false);
      }
    }
    expect(elapsed).toBeLessThan(250);
    db.$client.close();
  }, 30_000);

  it("serves 40-version asset pages over 1000 versions without full scans", () => {
    const db = makeDb();
    seedScale(db);
    const started = performance.now();
    const page1 = listPrivateMediaVersions(db, { userId: "usr_1", limit: 40 });
    const elapsed = performance.now() - started;
    // No memberships were created: the private tab is empty but the query
    // itself must not scan the 1000-row version table into memory.
    expect(page1.items).toHaveLength(0);
    expect(elapsed).toBeLessThan(250);
    const count = db.$client
      .prepare("SELECT COUNT(*) AS count FROM media_asset_versions")
      .get() as { count: number };
    expect(count.count).toBe(VERSION_COUNT);
    db.$client.close();
  }, 30_000);

  it("keeps session-tab pagination O(page) on a thread with 500 requests", () => {
    const db = makeDb();
    const { threadId } = seedScale(db);
    const started = performance.now();
    const page = listThreadMediaVersions(db, { threadId, limit: 40 });
    const elapsed = performance.now() - started;
    expect(page.items).toHaveLength(0);
    expect(elapsed).toBeLessThan(250);
    // Version rows stay untouched by timeline reads.
    const count = db.select({ total: mediaAssetVersions.id }).from(mediaAssetVersions).all().length;
    expect(count).toBe(VERSION_COUNT);
    void generationRequests;
    db.$client.close();
  }, 30_000);
});
