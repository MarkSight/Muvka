/**
 * 生成血缘 schema 的回归守卫：结构断言（列、索引、CHECK、外键）加真实库上的行为约束。
 *
 * 为何既测结构又测行为：结构断言挡的是「索引/CHECK 被顺手删掉或改名」——这类改动编译通过、
 * 现有读写也不报错，只在并发或脏数据下出事；行为约束挡的是「约束还在但已不生效」，
 * 两者互补。结构部分用 `getTableConfig` 读 drizzle 定义，不连库；行为部分建内存库跑真实迁移后
 * 靠插入/更新触发约束。
 * 守护的契约（设计 `docs/designs/2026-09-11-首页会话式生成与项目选择.md` D-022/D-024）：
 *   1. `generation_requests` 冻结 recipe / recipe_hash / capability_snapshot / resolver_trace，
 *      幂等键是 `(thread_id, client_request_id)`；三张表的 CHECK 与唯一索引不得减少。
 *   2. `generation_request_inputs` 的槽位唯一：同 request 内 ordinal 不得重复，
 *      `version + role` 不得重复；输入冻结指向不可变媒体版本。
 *   3. `generation_attempts` 的 attempt ordinal 唯一，remoteJobId 与 billingReference 跨 attempt
 *      不得复用；终态 attempt 必须带完成信息。
 *   4. `generation_request_outputs` 用复合外键 `(attempt_id, request_id)` 绑死同请求，
 *      ready 必须有媒体版本，failed/quarantined 必须有原因。
 *   5. `generation_events` 在同一 request 内 `seq` 唯一，事件只追加。
 * fixture 说明：seed 用 `u1`/`sc1`/`th1`/`gr1` 这类固定 id，时间戳统一为 1；
 * 每个用例重建内存库，避免约束用例互相污染。
 */
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type MarkArtLandDb, createDb, runMigrations } from "../index.js";
import {
  creationScopes,
  creationThreads,
  generationAttempts,
  generationEvents,
  generationRequestInputs,
  generationRequestOutputs,
  generationRequests,
  mediaAssetVersions,
  users,
} from "../schema.js";

const drizzleDir = fileURLToPath(new URL("../../drizzle", import.meta.url));

/** 读 drizzle 表定义（列、索引、CHECK、外键），不连数据库。 */
function config(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table);
}

describe("generation lineage schema", () => {
  it("freezes recipe, capability and trace on the request and keys idempotency per thread", () => {
    const request = config(generationRequests);
    expect(request.name).toBe("generation_requests");
    for (const column of [
      "scope_id",
      "thread_id",
      "client_request_id",
      "recipe",
      "recipe_hash",
      "capability_snapshot",
      "resolver_trace",
    ]) {
      expect(request.columns.find((entry) => entry.name === column)?.notNull).toBe(true);
    }
    expect(request.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "generation_requests_modality_check",
        "generation_requests_operation_check",
        "generation_requests_state_check",
      ]),
    );
    expect(
      request.indexes.find(
        (entry) => entry.config.name === "generation_requests_thread_client_unique",
      )?.config.unique,
    ).toBe(true);
    // 血缘：自引用的父请求（fork/variant/extend 图）加 scope/thread 两个 owner，共 3 个外键；
    // 跨请求的 attempt/output 连线由下面的行为用例证明。
    expect(request.foreignKeys.length).toBe(3);
  });

  it("keeps inputs frozen against immutable versions and forbids duplicate slots", () => {
    const input = config(generationRequestInputs);
    expect(input.foreignKeys).toHaveLength(3);
    expect(input.indexes.map((entry) => entry.config.name)).toEqual(
      expect.arrayContaining([
        "generation_request_inputs_role_ordinal_unique",
        "generation_request_inputs_version_role_unique",
      ]),
    );
    expect(input.checks.map((entry) => entry.name)).toContain(
      "generation_request_inputs_ordinal_check",
    );
  });

  it("appends attempts and blocks remote job / billing reuse", () => {
    const attempt = config(generationAttempts);
    expect(attempt.indexes.map((entry) => entry.config.name)).toEqual(
      expect.arrayContaining([
        "generation_attempts_request_ordinal_unique",
        "generation_attempts_id_request_unique",
        "generation_attempts_remote_job_unique",
        "generation_attempts_billing_unique",
      ]),
    );
    expect(attempt.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "generation_attempts_state_check",
        "generation_attempts_terminal_check",
      ]),
    );
  });

  it("binds outputs to their own request via a composite foreign key", () => {
    const output = config(generationRequestOutputs);
    // 复合外键 `(attempt_id, request_id)` → `attempts(id, request_id)`，外加指向媒体版本的一条；
    // 跨请求挂接被拒由下面的行为用例证明。
    expect(output.foreignKeys).toHaveLength(2);
    expect(output.columns.find((column) => column.name === "request_id")?.notNull).toBe(true);
    expect(output.checks.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "generation_request_outputs_state_check",
        "generation_request_outputs_ready_check",
        "generation_request_outputs_failure_check",
      ]),
    );
  });

  it("appends events with a stable monotonic sequence per request", () => {
    const events = config(generationEvents);
    expect(
      events.indexes.find((entry) => entry.config.name === "generation_events_request_seq_unique")
        ?.config.unique,
    ).toBe(true);
  });

  /**
   * 行为约束用例：每个用例一条全新内存库并跑真实迁移，靠真实 INSERT/UPDATE 触发约束，
   * 避免结构断言与运行行为脱节。
   */
  describe("behavioral constraints on a migrated database", () => {
    let db: MarkArtLandDb;

    beforeEach(() => {
      db = createDb(":memory:");
      runMigrations(db, drizzleDir);
    });

    afterEach(() => {
      db.$client.close();
    });

    /**
     * 铺最小前置数据：一个 private scope、一个会话线程、一个媒体版本。
     * 只建一条，后面的用例都复用它；冲突用例各自插新行。
     */
    function seedThread() {
      db.insert(users)
        .values({
          id: "u1",
          name: "alice",
          passwordHash: "h",
          role: "user",
          locale: "en",
          createdAt: 1,
        })
        .run();
      db.insert(creationScopes)
        .values({ id: "sc1", kind: "private", ownerUserId: "u1", projectId: null, createdAt: 1 })
        .run();
      db.insert(creationThreads)
        .values({ id: "th1", scopeId: "sc1", createdAt: 1, updatedAt: 1 })
        .run();
      db.insert(mediaAssetVersions)
        .values({
          id: "mv1",
          ownerUserId: "u1",
          dataRef: "images/a.png",
          sha256: "aa",
          byteLength: 3,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 1,
        })
        .run();
    }

    /** 造一条 generation_requests 行；`clientRequestId` 由 id 推出，同 id 即同幂等键。 */
    function seedRequest(id = "gr1") {
      db.insert(generationRequests)
        .values({
          id,
          scopeId: "sc1",
          threadId: "th1",
          clientRequestId: `client-${id}`,
          modality: "video",
          recipe: {},
          recipeHash: "rh",
          capabilitySnapshot: {},
          resolverTrace: {},
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }

    /** 造一条 attempt；provider/profile 取固定值，只 ordinal 与归属 request 变化。 */
    function seedAttempt(id: string, requestId: string, ordinal: number) {
      db.insert(generationAttempts)
        .values({
          id,
          requestId,
          ordinal,
          providerId: "hailuo-minimax",
          profileId: "p1",
          profileVersion: 1,
          wireSummary: {},
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }

    it("rejects a second request with the same thread + clientRequestId idempotency key", () => {
      seedThread();
      seedRequest();
      expect(() =>
        db
          .insert(generationRequests)
          .values({
            id: "gr2",
            scopeId: "sc1",
            threadId: "th1",
            clientRequestId: "client-gr1",
            modality: "video",
            recipe: {},
            recipeHash: "other",
            capabilitySnapshot: {},
            resolverTrace: {},
            createdAt: 2,
            updatedAt: 2,
          })
          .run(),
      ).toThrow();
    });

    it("rejects duplicate input ordinals and duplicate version+role slots", () => {
      seedThread();
      seedRequest();
      const values = {
        id: "in1",
        requestId: "gr1",
        mediaVersionId: "mv1",
        role: "reference_image",
        ordinal: 0,
        frozenHash: "aa",
        sourceScopeId: "sc1",
        createdAt: 1,
      };
      db.insert(generationRequestInputs).values(values).run();
      expect(() =>
        db
          .insert(generationRequestInputs)
          .values({ ...values, id: "in2" })
          .run(),
      ).toThrow();
      expect(() =>
        db
          .insert(generationRequestInputs)
          .values({ ...values, id: "in3", ordinal: 1 })
          .run(),
      ).toThrow();
    });

    it("rejects duplicate attempt ordinals and terminal attempts without completion", () => {
      seedThread();
      seedRequest();
      seedAttempt("at1", "gr1", 0);
      expect(() => seedAttempt("at2", "gr1", 0)).toThrow();
      expect(() =>
        db
          .insert(generationAttempts)
          .values({
            id: "at3",
            requestId: "gr1",
            ordinal: 1,
            state: "failed",
            providerId: "hailuo-minimax",
            profileId: "p1",
            profileVersion: 1,
            wireSummary: {},
            createdAt: 1,
            updatedAt: 1,
          })
          .run(),
      ).toThrow();
    });

    it("rejects reusing a remote job id or billing reference across attempts", () => {
      seedThread();
      seedRequest("gr1");
      seedRequest("gr2");
      seedAttempt("at1", "gr1", 0);
      db.update(generationAttempts)
        .set({ remoteJobId: "job-1", billingReference: "bill-1", state: "polling" })
        .where(eq(generationAttempts.id, "at1"))
        .run();
      seedAttempt("at2", "gr2", 0);
      expect(() =>
        db
          .update(generationAttempts)
          .set({ remoteJobId: "job-1" })
          .where(eq(generationAttempts.id, "at2"))
          .run(),
      ).toThrow();
      expect(() =>
        db
          .update(generationAttempts)
          .set({ billingReference: "bill-1" })
          .where(eq(generationAttempts.id, "at2"))
          .run(),
      ).toThrow();
      // 换一个没用过的 remote job id 就能通过。
      db.update(generationAttempts)
        .set({ remoteJobId: "job-2" })
        .where(eq(generationAttempts.id, "at2"))
        .run();
    });

    it("rejects an output attached to an attempt of another request", () => {
      seedThread();
      seedRequest("gr1");
      seedRequest("gr2");
      seedAttempt("at1", "gr1", 0);
      expect(() =>
        db
          .insert(generationRequestOutputs)
          .values({
            id: "out1",
            requestId: "gr2",
            attemptId: "at1",
            ordinal: 0,
            mediaKind: "video",
            createdAt: 1,
            updatedAt: 1,
          })
          .run(),
      ).toThrow();
    });

    it("rejects ready outputs without a media version and failures without a reason", () => {
      seedThread();
      seedRequest();
      seedAttempt("at1", "gr1", 0);
      expect(() =>
        db
          .insert(generationRequestOutputs)
          .values({
            id: "out1",
            requestId: "gr1",
            attemptId: "at1",
            ordinal: 0,
            state: "ready",
            mediaKind: "video",
            createdAt: 1,
            updatedAt: 1,
          })
          .run(),
      ).toThrow();
      expect(() =>
        db
          .insert(generationRequestOutputs)
          .values({
            id: "out2",
            requestId: "gr1",
            attemptId: "at1",
            ordinal: 0,
            state: "failed",
            mediaKind: "video",
            createdAt: 1,
            updatedAt: 1,
          })
          .run(),
      ).toThrow();
    });

    it("keeps the event sequence unique per request", () => {
      seedThread();
      seedRequest();
      const values = {
        id: "ev1",
        requestId: "gr1",
        seq: 1,
        type: "accepted",
        payload: {},
        createdAt: 1,
      };
      db.insert(generationEvents).values(values).run();
      expect(() =>
        db
          .insert(generationEvents)
          .values({ ...values, id: "ev2" })
          .run(),
      ).toThrow();
    });
  });
});
