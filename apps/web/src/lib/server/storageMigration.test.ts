import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentSessions,
  assets,
  createDb,
  derivedAssets,
  imageFlows,
  runMigrations,
  skillRegistry,
  storyboards,
} from "@markartland/db";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storageStats } from "./storage";
import { migrateRemoteMediaToStorage, migrateStoredFileRefsToDataRoot } from "./storageMigration";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return db;
}

describe("migrateRemoteMediaToStorage", () => {
  let root: string;
  let originalFetch: typeof globalThis.fetch;
  let originalDataDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mal-storage-"));
    originalDataDir = process.env.MARKARTLAND_DATA_DIR;
    process.env.MARKARTLAND_DATA_DIR = root;
    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "content-type": "image/png" },
      });
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalDataDir === undefined) delete process.env.MARKARTLAND_DATA_DIR;
    else process.env.MARKARTLAND_DATA_DIR = originalDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("downloads legacy remote media into storage and rewrites database paths", async () => {
    const db = makeDb();
    db.insert(assets)
      .values({
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        description: "",
        prompt: "",
        generatedImagePath: "https://comfy.test/view?filename=hero.png&type=output",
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
        generatedImagePath: "https://comfy.test/view?filename=pose.png&type=output",
        generationState: "succeeded",
        usageScenario: "",
        createdAt: 1,
      })
      .run();

    const result = await migrateRemoteMediaToStorage(db);

    expect(result.migrated).toBe(2);
    expect(storageStats(db).categories.find((c) => c.category === "images")?.files).toBe(2);
    expect(
      db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.generatedImagePath,
    ).toMatch(/^storage\/images\/obj_.*\.png$/);
    expect(
      db.select().from(derivedAssets).where(eq(derivedAssets.id, "drv_1")).get()
        ?.generatedImagePath,
    ).toMatch(/^storage\/images\/obj_.*\.png$/);
  });

  it("rewrites legacy absolute Data Root file references to portable relative refs", async () => {
    const db = makeDb();
    const legacyImage = "C:\\Users\\Old\\.markartland\\storage\\images\\hero.png";
    const legacyAudio = "C:\\Users\\Old\\.markartland\\storage\\audio\\line.wav";
    const legacyChunk = "C:\\Users\\Old\\.markartland\\projects\\prj_1\\chunks\\chunk-1.md";
    const legacySkill = "C:\\Users\\Old\\.markartland\\skills\\custom-skill\\SKILL.md";

    db.insert(assets)
      .values({
        id: "ast_abs",
        projectId: "prj_1",
        type: "character",
        name: "Hero",
        description: "",
        prompt: "",
        referenceImagePath: legacyImage,
        generatedImagePath: legacyImage,
        generationState: "succeeded",
        relatedScriptIds: [],
        relatedStoryboardIds: [],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(imageFlows)
      .values({
        id: "ifl_abs",
        projectId: "prj_1",
        referenceImagePaths: [legacyImage, "https://example.test/remote.png"],
        prompt: "paint",
        model: "model",
        resultImagePath: legacyImage,
        state: "succeeded",
        createdAt: 1,
      })
      .run();
    db.insert(storyboards)
      .values({
        id: "sbd_abs",
        projectId: "prj_1",
        order: 0,
        imagePath: legacyImage,
        audioPath: legacyAudio,
        generationState: "succeeded",
        relatedAssetIds: [],
        retries: [],
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(agentSessions)
      .values({
        id: "ses_abs",
        projectId: "prj_1",
        systemPrompt: "prompt",
        messages: [],
        chunks: [{ path: legacyChunk, topics: "old", createdAt: 1 }],
        model: "model",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(skillRegistry)
      .values({
        id: "skl_abs",
        name: "custom-skill",
        description: "",
        path: legacySkill,
        md5: "",
        enabled: true,
        version: 1,
        updatedAt: 1,
      })
      .run();

    const result = migrateStoredFileRefsToDataRoot(db);

    expect(result.migrated).toBe(8);
    expect(db.select().from(assets).where(eq(assets.id, "ast_abs")).get()).toMatchObject({
      referenceImagePath: "storage/images/hero.png",
      generatedImagePath: "storage/images/hero.png",
    });
    expect(db.select().from(imageFlows).where(eq(imageFlows.id, "ifl_abs")).get()).toMatchObject({
      referenceImagePaths: ["storage/images/hero.png", "https://example.test/remote.png"],
      resultImagePath: "storage/images/hero.png",
    });
    expect(db.select().from(storyboards).where(eq(storyboards.id, "sbd_abs")).get()).toMatchObject({
      imagePath: "storage/images/hero.png",
      audioPath: "storage/audio/line.wav",
    });
    expect(
      db.select().from(agentSessions).where(eq(agentSessions.id, "ses_abs")).get()?.chunks,
    ).toEqual([{ path: "projects/prj_1/chunks/chunk-1.md", topics: "old", createdAt: 1 }]);
    expect(db.select().from(skillRegistry).where(eq(skillRegistry.id, "skl_abs")).get()?.path).toBe(
      "skills/custom-skill/SKILL.md",
    );
  });

  it("regression: quarantines absolute paths outside Data Root instead of preserving them", () => {
    const db = makeDb();
    const outside = join(root, "..", "outside-secret.png");
    db.insert(assets)
      .values({
        id: "ast_escape",
        projectId: "prj_1",
        type: "character",
        name: "Escape",
        referenceImagePath: outside,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const result = migrateStoredFileRefsToDataRoot(db);

    expect(result.quarantined).toBe(1);
    expect(db.select().from(assets).where(eq(assets.id, "ast_escape")).get()?.referenceImagePath).toBe(
      null,
    );
  });
});
