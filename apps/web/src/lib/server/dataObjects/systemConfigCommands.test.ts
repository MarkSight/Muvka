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
import { hydrateProviderConfig } from "../secrets";
import {
  MissingRequiredProviderInputs,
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
  it("saves official MiniMax credentials through the system provider contract", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "minimax")!;

    upsertProviderConfig(db, provider, {
      enabled: true,
      inputValues: { apiKey: "minimax-system-key" },
    });

    const row = db
      .select()
      .from(providerConfigs)
      .where(eq(providerConfigs.providerId, provider.id))
      .get()!;
    expect(row.enabled).toBe(true);
    expect(hydrateProviderConfig(row).inputValues).toEqual({ apiKey: "minimax-system-key" });
    expect(provider.endpoints.baseUrl).toBe("https://api.minimax.io/anthropic/v1");
  });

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
    const values = { apiKey: "system-key", baseUrl: "https://api.example.test/v1" };

    upsertProviderConfig(db, provider, { enabled: true, inputValues: values });
    upsertProviderConfig(db, provider, { enabled: true, inputValues: values }, "usr_a");
    upsertProviderConfig(db, provider, { enabled: true, inputValues: values }, "usr_b");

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

  it("rejects a value save whose merged inputs still miss required fields (D-003)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "openai-compatible")!;
    expect(() =>
      upsertProviderConfig(db, provider, {
        enabled: false,
        inputValues: { apiKey: "k" },
      }),
    ).toThrow(MissingRequiredProviderInputs);
    expect(db.select().from(providerConfigs).all()).toHaveLength(0);

    // A complete save lands, and re-saving just the base URL passes because the
    // stored key is merged back in before the required check.
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "k", baseUrl: "https://a.test/v1" },
    });
    upsertProviderConfig(db, provider, {
      inputValues: { baseUrl: "https://b.test/v1" },
    });
    const row = db.select().from(providerConfigs).get()!;
    expect(Object.keys(row.inputValues).sort()).toEqual(["apiKey", "baseUrl"]);
    expect(row.inputValues.baseUrl).toBe("https://b.test/v1");
  });

  it("voids the stored test verdict when credentials change but keeps it otherwise (D-004)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    upsertProviderConfig(db, provider, {
      enabled: true,
      inputValues: { apiKey: "k1", baseUrl: "https://a.test/v1" },
    });
    const row = () => db.select().from(providerConfigs).get()!;

    db.update(providerConfigs)
      .set({ lastTestAt: 111, lastTestOk: true })
      .where(eq(providerConfigs.id, row().id))
      .run();

    // Unrelated save (model list) must not void the verdict.
    upsertProviderConfig(db, provider, { enabledModels: ["m1"] });
    expect(row().lastTestOk).toBe(true);

    // Re-saving the same values must not void it either.
    upsertProviderConfig(db, provider, { inputValues: { apiKey: "k1" } });
    expect(row().lastTestOk).toBe(true);

    // A credential change does — even though the stored ref shape is identical.
    upsertProviderConfig(db, provider, { inputValues: { apiKey: "k2" } });
    expect(row().lastTestAt).toBeNull();
    expect(row().lastTestOk).toBeNull();
  });

  it("applies explicit clearKeys even when a draft re-submits the masked value (D-003)", () => {
    const db = makeDb();
    const provider = BUILTIN_PROVIDERS.find((row) => row.id === "deepseek")!;
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "k1", baseUrl: "https://a.test/v1" },
    });
    // Clearing the key while a stale draft still carries the masked marker.
    upsertProviderConfig(db, provider, {
      inputValues: { apiKey: "•••" },
      clearKeys: ["apiKey"],
    });
    const row = db.select().from(providerConfigs).get()!;
    expect(row.inputValues.apiKey).toBeUndefined();
    expect(row.inputValues.baseUrl).toBe("https://a.test/v1");
    expect(row.lastTestOk).toBeNull();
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
