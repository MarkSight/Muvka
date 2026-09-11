import { join } from "node:path";
import { createDb, runMigrations } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import type { ProviderConfig } from "@markartland/shared";
import { beforeEach, describe, expect, it } from "vitest";
import { cachedModelDiscovery, modelDiscoveryCacheKey } from "./modelDiscoveryCache";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("cachedModelDiscovery", () => {
  let db: ReturnType<typeof makeDb>;

  beforeEach(() => {
    db = makeDb();
  });

  it("reuses remote model discovery results until the 15 minute TTL expires", async () => {
    let calls = 0;
    const discover = async () => {
      calls++;
      return [
        { kind: "text" as const, name: "qwen", modelName: "qwen", source: "remote" as const },
      ];
    };

    await cachedModelDiscovery(db, "lmstudio:text:a", discover);
    const models = await cachedModelDiscovery(db, "lmstudio:text:a", discover);

    expect(calls).toBe(1);
    expect(models.map((model) => model.modelName)).toEqual(["qwen"]);

    // Expire the cached payload by backdating it beyond the TTL.
    const { settings } = await import("@markartland/db");
    const { eq } = await import("drizzle-orm");
    const row = db
      .select()
      .from(settings)
      .where(eq(settings.key, "model_discovery:lmstudio:text:a"))
      .get()!;
    const payload = JSON.parse(row.value) as { updatedAt: number; models: unknown };
    db.update(settings)
      .set({
        value: JSON.stringify({ ...payload, updatedAt: Date.now() - 16 * 60 * 1000 }),
      })
      .where(eq(settings.key, "model_discovery:lmstudio:text:a"))
      .run();
    await cachedModelDiscovery(db, "lmstudio:text:a", discover);
    expect(calls).toBe(2);
  });

  it("refreshes cached remote models when forced", async () => {
    let calls = 0;
    const discover = async () => {
      calls++;
      return [
        {
          kind: "text" as const,
          name: `qwen-${calls}`,
          modelName: `qwen-${calls}`,
          source: "remote" as const,
        },
      ];
    };

    await cachedModelDiscovery(db, "lmstudio:text:a", discover);
    const models = await cachedModelDiscovery(db, "lmstudio:text:a", discover, {
      forceRefresh: true,
    });

    expect(calls).toBe(2);
    expect(models[0]?.modelName).toBe("qwen-2");
  });

  it("does not cache static fallback results", async () => {
    let calls = 0;
    const discover = async () => {
      calls++;
      return [
        {
          kind: "text" as const,
          name: "Loaded local model",
          modelName: "local-model",
          source: "static" as const,
        },
      ];
    };

    await cachedModelDiscovery(db, "lmstudio:text:a", discover);
    await cachedModelDiscovery(db, "lmstudio:text:a", discover);

    expect(calls).toBe(2);
  });

  it("gives two owners' different provider configs distinct cache keys, never leaking one owner's discovery result to another (D9)", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "deepseek")!;
    const configFor = (apiKey: string): ProviderConfig => ({
      id: `cfg_${apiKey}`,
      providerId: "deepseek",
      enabled: true,
      inputValues: { apiKey },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    });

    const keyForA = modelDiscoveryCacheKey(def, configFor("a-key"), "text", "usr_a");
    const keyForB = modelDiscoveryCacheKey(def, configFor("b-key"), "text", "usr_b");
    expect(keyForA).not.toBe(keyForB);

    const discoverA = async () => [
      { kind: "text" as const, name: "A's model", modelName: "a-model", source: "remote" as const },
    ];
    const discoverB = async () => [
      { kind: "text" as const, name: "B's model", modelName: "b-model", source: "remote" as const },
    ];
    await cachedModelDiscovery(db, keyForA, discoverA);
    const resultForB = await cachedModelDiscovery(db, keyForB, discoverB);

    expect(resultForB.map((model) => model.modelName)).toEqual(["b-model"]);
  });

  it("separates cache entries by scope even when two users share identical credentials (D-004)", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "deepseek")!;
    const config = (id: string): ProviderConfig => ({
      id,
      providerId: "deepseek",
      enabled: true,
      inputValues: { apiKey: "shared-key" },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    });

    const keyA = modelDiscoveryCacheKey(def, config("cfg_a"), "text", "usr_a");
    const keyB = modelDiscoveryCacheKey(def, config("cfg_b"), "text", "usr_b");
    const keySystem = modelDiscoveryCacheKey(def, config("cfg_sys"), "text", "system");
    expect(new Set([keyA, keyB, keySystem]).size).toBe(3);

    let calls = 0;
    const discover = async () => {
      calls++;
      return [
        { kind: "text" as const, name: "m", modelName: `m-${calls}`, source: "remote" as const },
      ];
    };
    await cachedModelDiscovery(db, keyA, discover);
    const forB = await cachedModelDiscovery(db, keyB, discover);
    expect(forB[0]?.modelName).toBe("m-2");
  });

  it("re-requests discovery when the credential fingerprint changes (D-004)", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "deepseek")!;
    const config = (apiKey: string): ProviderConfig => ({
      id: "cfg_rotate",
      providerId: "deepseek",
      enabled: true,
      inputValues: { apiKey },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    });

    let calls = 0;
    const discover = async () => {
      calls++;
      return [
        { kind: "text" as const, name: "m", modelName: `m-${calls}`, source: "remote" as const },
      ];
    };

    const before = modelDiscoveryCacheKey(def, config("key-1"), "text", "usr_a");
    await cachedModelDiscovery(db, before, discover);
    const after = modelDiscoveryCacheKey(def, config("key-2"), "text", "usr_a");
    expect(after).not.toBe(before);
    const rotated = await cachedModelDiscovery(db, after, discover);
    expect(calls).toBe(2);
    expect(rotated[0]?.modelName).toBe("m-2");
  });
});
