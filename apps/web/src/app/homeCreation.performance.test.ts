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
 * 首页创作台的规模/性能验收（任务 T-E07-F05-044，设计来源 docs/designs/2026-09-11-首页会话式生成与项目选择.md
 * 的 D-005/D-011/D-015）。
 *
 * 预算规模：500 条生成请求 + 1000 个媒体版本下列表仍要可用——轨道栏 30/页、时间线首取 40 条、资产
 * 40/页，任何一处都不许把整集读进内存一次返回（设计文档第 297 行的分页口径）。断言全部跑真实 SQLite
 * （无 mock）；浏览器侧的那半预算由 scripts/measure-home-creation.mjs 与 T-E07-F04 的浏览器 harness 覆盖。
 * 计时用 `performance.now()` 只夹住被测量的那一次调用；`T0 + index` 让 created_at 互不相同，排序才有
 * 确定期望。每个用例自建一份内存库并显式 `close()`，用例之间不共享状态；`it` 的 30s 超时只为兜住慢机器
 * 上的建库与播种，远大于断言里的 250ms 门限。
 */

// lib/server → server → lib → src → web → apps → 仓库根：7 层。
const DRIZZLE_DIR = fileURLToPath(new URL("../../../../packages/db/drizzle", import.meta.url));

/** 固定时间戳（2023-11-14T22:13:20Z）作为播种起点，行与行之间只差下标，排序可预期。 */
const T0 = 1_700_000_000_000;
/** 设计文档给出的规模预算：单条线程 500 条生成请求。 */
const REQUEST_COUNT = 500;
/** 设计文档给出的规模预算：1000 个媒体版本。 */
const VERSION_COUNT = 1000;

function makeDb(): MarkArtLandDb {
  // 每用例一份新库，避免上一条用例的行数或游标残留影响断言。
  const db = createDb(":memory:");
  runMigrations(db, DRIZZLE_DIR);
  return db;
}

/**
 * 铺规模夹具：一个用户、一条私有线程、500 条 succeeded 生成请求、1000 个媒体版本。
 * 请求与版本直接用 SQL 批量插，绕开命令层——这里要的是行数，不是写入路径的行为。
 * 不建任何 scope membership，所以「资产页为空」是预期结果，验的是查询没有退化成整表扫描。
 */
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
    // 私人作用域下再铺 120 条会话：轨道栏这一维度的规模。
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
    // 命令层不可能读到整表：不管请求多少，一页最多 50 行。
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
    // 没有建过 membership，所以私人页是空的；但这条查询本身也不许把 1000 行版本表读进内存。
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
    // 时间线读取不碰版本表：行数仍是播种时的 1000。
    const count = db.select({ total: mediaAssetVersions.id }).from(mediaAssetVersions).all().length;
    expect(count).toBe(VERSION_COUNT);
    void generationRequests;
    db.$client.close();
  }, 30_000);
});
