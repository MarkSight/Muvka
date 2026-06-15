import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets, createDb, derivedAssets, runMigrations, settings } from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storageStats } from "./storage";
import { migrateRemoteMediaToStorage } from "./storageMigration";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("migrateRemoteMediaToStorage", () => {
  let root: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mal-storage-"));
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      });
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    rmSync(root, { recursive: true, force: true });
  });

  it("downloads legacy remote media into storage and rewrites database paths", async () => {
    const db = makeDb();
    db.insert(settings).values({ key: "storage_root", value: root }).run();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        description: "",
        prompt: "",
        generatedImagePath: "http://comfy.local/view?filename=hero.png&type=output",
        generationState: "succeeded",
        relatedScriptIds: [],
        relatedStoryboardIds: [],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "drv_1",
        projectId: "prj_1",
        baseAssetId: "ast_1",
        kind: "pose",
        name: "Hero pose",
        prompt: "",
        generatedImagePath: "http://comfy.local/view?filename=pose.png&type=output",
        generationState: "succeeded",
        usageScenario: "",
        createdAt: 1,
      })
      .run();

    const result = await migrateRemoteMediaToStorage(db);

    expect(result.migrated).toBe(2);
    expect(storageStats(db).categories.find((c) => c.category === "images")?.files).toBe(2);
    // Normalize separators so the assertion holds on Windows (\) and POSIX (/).
    const toPosix = (p: string | null | undefined) => (p ?? "").replace(/\\/g, "/");
    const expected = new RegExp(
      `^${toPosix(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/images/obj_.*\\.png$`,
    );
    expect(toPosix(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.generatedImagePath)).toMatch(
      expected,
    );
    expect(
      toPosix(
        db.select().from(derivedAssets).where(eq(derivedAssets.id, "drv_1")).get()
          ?.generatedImagePath,
      ),
    ).toMatch(expected);
  });
});
