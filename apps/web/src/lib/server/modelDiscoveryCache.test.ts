import { join } from "node:path";
import { createDb, runMigrations } from "@markartland/db";
import { beforeEach, describe, expect, it } from "vitest";
import { cachedModelDiscovery } from "./modelDiscoveryCache";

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
});
