import { join } from "node:path";
import {
  comfyApiFiles,
  createDb,
  eq,
  modelBindings,
  providerConfigs,
  runMigrations,
} from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { describe, expect, it } from "vitest";
import {
  createComfyWorkflowFile,
  deleteComfyWorkflowFile,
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
