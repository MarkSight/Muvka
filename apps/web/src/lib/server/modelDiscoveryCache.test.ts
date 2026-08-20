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

  it("reuses remote model discovery results until forced", async () => {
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

    const keyForA = modelDiscoveryCacheKey(def, configFor("a-key"), "text");
    const keyForB = modelDiscoveryCacheKey(def, configFor("b-key"), "text");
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
});
