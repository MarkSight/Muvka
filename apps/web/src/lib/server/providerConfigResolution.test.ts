import { join } from "node:path";
import { createDb, projects, providerConfigs, runMigrations, users } from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  enabledProviderConfigsForOwner,
  resolveOwnerIdForProject,
  resolveProviderConfigForOwner,
} from "./providerConfigResolution";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

function seedUser(db: ReturnType<typeof makeDb>, userId: string) {
  db.insert(users)
    .values({ id: userId, name: userId, passwordHash: "h", locale: "en", createdAt: 1 })
    .onConflictDoNothing()
    .run();
}

function seedUserAndProject(db: ReturnType<typeof makeDb>, userId: string, projectId: string) {
  seedUser(db, userId);
  db.insert(projects)
    .values({ id: projectId, userId, name: "p", createdAt: 1, updatedAt: 1 })
    .run();
}

function seedConfig(
  db: ReturnType<typeof makeDb>,
  id: string,
  providerId: string,
  userId: string | null,
  apiKey: string,
) {
  if (userId) seedUser(db, userId);
  db.insert(providerConfigs)
    .values({
      id,
      providerId,
      userId,
      enabled: true,
      inputValues: { apiKey },
      enabledModels: [],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    })
    .run();
}

describe("resolveOwnerIdForProject (F5)", () => {
  it("resolves the project's owning user", () => {
    const db = makeDb();
    seedUserAndProject(db, "usr_a", "prj_a");
    expect(resolveOwnerIdForProject(db, "prj_a")).toBe("usr_a");
  });

  it("returns null (not throw) when the project no longer exists (D4)", () => {
    const db = makeDb();
    expect(resolveOwnerIdForProject(db, "prj_missing")).toBeNull();
  });
});

describe("enabledProviderConfigsForOwner / resolveProviderConfigForOwner (D1-D3)", () => {
  it("prefers the owner's personal config over the system one for the same provider (D1)", () => {
    const db = makeDb();
    seedConfig(db, "cfg_system", "deepseek", null, "system-key");
    seedConfig(db, "cfg_a", "deepseek", "usr_a", "a-key");

    const resolved = resolveProviderConfigForOwner(db, "deepseek", "usr_a");
    expect(resolved?.tier).toBe("user");
    expect(resolved?.config.id).toBe("cfg_a");
    expect(resolved?.config.inputValues.apiKey).toBe("a-key");
  });

  it("falls back to the system config when the owner has none for that provider (D2)", () => {
    const db = makeDb();
    seedConfig(db, "cfg_system", "deepseek", null, "system-key");

    const resolved = resolveProviderConfigForOwner(db, "deepseek", "usr_a");
    expect(resolved?.tier).toBe("system");
    expect(resolved?.config.id).toBe("cfg_system");
  });

  it("reports no match when neither tier is enabled for that provider (D3)", () => {
    const db = makeDb();
    expect(resolveProviderConfigForOwner(db, "deepseek", "usr_a")).toBeNull();
  });

  it("two different users' personal configs for the same provider never cross (D1/D7)", () => {
    const db = makeDb();
    seedConfig(db, "cfg_a", "deepseek", "usr_a", "a-key");
    seedConfig(db, "cfg_b", "deepseek", "usr_b", "b-key");

    const forA = resolveProviderConfigForOwner(db, "deepseek", "usr_a");
    const forB = resolveProviderConfigForOwner(db, "deepseek", "usr_b");
    expect(forA?.config.id).toBe("cfg_a");
    expect(forB?.config.id).toBe("cfg_b");
    expect(forA?.config.inputValues.apiKey).not.toBe(forB?.config.inputValues.apiKey);
  });

  it("a disabled personal config falls back to the system tier, not a not-found (D2)", () => {
    const db = makeDb();
    seedConfig(db, "cfg_system", "deepseek", null, "system-key");
    seedUser(db, "usr_a");
    db.insert(providerConfigs)
      .values({
        id: "cfg_a_disabled",
        providerId: "deepseek",
        userId: "usr_a",
        enabled: false,
        inputValues: { apiKey: "a-key" },
        enabledModels: [],
        concurrency: null,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      })
      .run();

    const resolved = resolveProviderConfigForOwner(db, "deepseek", "usr_a");
    expect(resolved?.tier).toBe("system");
  });

  it("enabledProviderConfigsForOwner(db, null) is system-tier only, never a personal row", () => {
    const db = makeDb();
    seedConfig(db, "cfg_system", "deepseek", null, "system-key");
    seedConfig(db, "cfg_a", "deepseek", "usr_a", "a-key");

    const configs = enabledProviderConfigsForOwner(db, null);
    expect(configs).toHaveLength(1);
    expect(configs[0]?.tier).toBe("system");
  });
});
