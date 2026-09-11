import { join } from "node:path";
import {
  and,
  comfyApiFiles,
  createDb,
  eq,
  isNull,
  modelBindings,
  providerConfigs,
  runMigrations,
  users,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { describe, expect, it } from "vitest";
import {
  createComfyWorkflowFile,
  deleteComfyWorkflowFile,
  deleteProviderConfig,
  failComfyWorkflowFile,
  upsertGlobalModelBinding,
  upsertProviderConfig,
} from "./systemConfigCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  return db;
}

describe("system config commands", () => {
  it("upserts provider config and preserves binding repair", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "generic-video")!;
    upsertProviderConfig(db, provider, { enabled: true, enabledModels: ["default"] });
    upsertProviderConfig(db, provider, { concurrency: 2 });
    const row = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .get()!;
    expect(row.enabled).toBe(true);
    expect(row.concurrency).toBe(2);
  });
  it.each([null, "usr_test"])(
    "regression: 修改连接后旧检测失效，调度配置保留检测（2026-09-11，%s）",
    (owner) => {
      const db = makeDb();
      if (owner)
        db.insert(users)
          .values({ id: owner, name: owner, passwordHash: "h", locale: "zh", createdAt: 1 })
          .run();
      const provider = BUILTIN_PROVIDERS.find((row) => row.id === "lmstudio")!;
      upsertProviderConfig(db, provider, { enabled: false }, owner);
      const row = db.select().from(providerConfigs).get()!;
      const mark = () =>
        db
          .update(providerConfigs)
          .set({ lastTestOk: true, lastTestAt: 1000 })
          .where(eq(providerConfigs.id, row.id))
          .run();
      mark();
      upsertProviderConfig(db, provider, { concurrency: 2 }, owner);
      expect(db.select().from(providerConfigs).get()?.lastTestOk).toBe(true);
      upsertProviderConfig(
        db,
        provider,
        { inputValues: { baseUrl: "http://localhost:9999" } },
        owner,
      );
      expect(db.select().from(providerConfigs).get()).toMatchObject({
        lastTestOk: null,
        lastTestAt: null,
      });
      mark();
      upsertProviderConfig(db, provider, { enabled: true }, owner);
      expect(db.select().from(providerConfigs).get()).toMatchObject({
        lastTestOk: null,
        lastTestAt: null,
      });
    },
  );
  it("upserts one global binding per slot", () => {
    const db = makeDb();
    upsertGlobalModelBinding(db, {
      kind: "video",
      slot: "default",
      providerId: "a",
      modelName: "one",
    });
    upsertGlobalModelBinding(db, {
      kind: "video",
      slot: "default",
      providerId: "b",
      modelName: "two",
    });
    expect(db.select().from(modelBindings).all()).toHaveLength(1);
    expect(db.select().from(modelBindings).all()[0]?.modelName).toBe("two");
  });
  it("keeps each user's personal connection isolated from the system tier and from each other (D1/D5/D7)", () => {
    const db = makeDb();
    db.insert(users)
      .values([
        { id: "usr_a", name: "A", passwordHash: "h", locale: "en", createdAt: 1 },
        { id: "usr_b", name: "B", passwordHash: "h", locale: "en", createdAt: 1 },
      ])
      .run();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;

    upsertProviderConfig(db, provider, { enabled: true, inputValues: { apiKey: "system-key" } });
    upsertProviderConfig(
      db,
      provider,
      { enabled: true, inputValues: { apiKey: "a-key" } },
      "usr_a",
    );
    upsertProviderConfig(
      db,
      provider,
      { enabled: true, inputValues: { apiKey: "b-key" } },
      "usr_b",
    );

    const rows = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .all();
    // Three independent rows — one per tier/owner — not one row overwritten by the next call.
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.userId))).toEqual(new Set([null, "usr_a", "usr_b"]));

    // D5: admin's system-tier view (isNull(userId)) never surfaces a personal row.
    const systemRows = db
      .select()
      .from(providerConfigs)
      .where(and(eq(providerConfigs.providerId, provider.id), isNull(providerConfigs.userId)))
      .all();
    expect(systemRows).toHaveLength(1);
    expect(systemRows[0]?.userId).toBeNull();

    // D7: deleting one user's personal row never touches another user's or the system's.
    deleteProviderConfig(db, provider.id, "usr_a");
    const remaining = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .all();
    expect(remaining.map((r) => r.userId).sort()).toEqual([null, "usr_b"].sort());

    // Deleting again (already gone) is a no-op, not an error.
    expect(() => deleteProviderConfig(db, provider.id, "usr_a")).not.toThrow();
  });

  it("owns workflow create, failure and delete", () => {
    const db = makeDb();
    const row = createComfyWorkflowFile(db, { name: "Flow", kind: "video", json: "{}" });
    failComfyWorkflowFile(db, row.id, "bad");
    expect(db.select().from(comfyApiFiles).where(eq(comfyApiFiles.id, row.id)).get()?.status).toBe(
      "failed",
    );
    expect(deleteComfyWorkflowFile(db, row.id)).toBe(1);
  });
});
