import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets, createDb, derivedAssets, runMigrations, toDataRef } from "@markartland/db";
import { describe, expect, it } from "vitest";
import { resolveAgentMentionReferences } from "./agentReferenceInputs";

function makeDb() {
  const root = mkdtempSync(join(tmpdir(), "mal-agent-ref-inputs-"));
  process.env.MARKARTLAND_DATA_DIR = root;
  const db = createDb(":memory:");
  runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
  return { db, root };
}

describe("agent reference mention inputs", () => {
  it("resolves canonical asset-id mentions to text plus provider-facing image refs", () => {
    const { db, root } = makeDb();
    const imagePath = join(root, "projects", "p1", "assets", "hero.png");
    mkdirSync(join(imagePath, ".."), { recursive: true });
    writeFileSync(imagePath, "image");
    db.insert(assets)
      .values({
        id: "ast_hero",
        projectId: "p1",
        type: "character",
        name: "Hero",
        description: "main character",
        prompt: "hero prompt",
        referenceImagePath: toDataRef(imagePath),
        generatedImagePath: null,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const result = resolveAgentMentionReferences(db, "p1", "use @[asset:ast_hero]");

    expect(result.text).toContain("main character");
    expect(result.text).toContain("hero prompt");
    expect(result.files).toEqual([
      {
        localRef: toDataRef(imagePath),
        filename: "hero.png",
        mediaType: "image/png",
        sourceKind: "asset_mention",
        sourceId: "ast_hero",
      },
    ]);
  });

  it("uses generated images before reference images and deduplicates repeated mentions", () => {
    const { db, root } = makeDb();
    const referencePath = join(root, "projects", "p1", "assets", "scene-ref.jpg");
    const generatedPath = join(root, "projects", "p1", "assets", "scene-final.webp");
    mkdirSync(join(referencePath, ".."), { recursive: true });
    writeFileSync(referencePath, "reference");
    writeFileSync(generatedPath, "generated");
    db.insert(assets)
      .values({
        id: "ast_scene",
        projectId: "p1",
        type: "scene",
        name: "Grand Hall",
        description: "wide hall",
        prompt: "hall prompt",
        referenceImagePath: toDataRef(referencePath),
        generatedImagePath: toDataRef(generatedPath),
        createdAt: 1,
        updatedAt: 1,
      })
      .run();

    const result = resolveAgentMentionReferences(
      db,
      "p1",
      "use @[asset:Grand Hall] and @[asset:Grand Hall]",
    );

    expect(result.files).toEqual([
      {
        localRef: toDataRef(generatedPath),
        filename: "scene-final.webp",
        mediaType: "image/webp",
        sourceKind: "asset_mention",
        sourceId: "ast_scene",
      },
    ]);
  });

  it("resolves derived asset-id mentions to provider-facing image refs", () => {
    const { db, root } = makeDb();
    const basePath = join(root, "projects", "p1", "assets", "base.png");
    const derivedPath = join(root, "projects", "p1", "assets", "derived.png");
    mkdirSync(join(basePath, ".."), { recursive: true });
    writeFileSync(basePath, "base");
    writeFileSync(derivedPath, "derived");
    db.insert(assets)
      .values({
        id: "ast_base",
        projectId: "p1",
        type: "character",
        name: "Base",
        description: "base character",
        prompt: "base prompt",
        referenceImagePath: toDataRef(basePath),
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(derivedAssets)
      .values({
        id: "dst_pose",
        projectId: "p1",
        baseAssetId: "ast_base",
        kind: "pose",
        name: "Pose",
        prompt: "pose prompt",
        generatedImagePath: toDataRef(derivedPath),
        createdAt: 1,
      })
      .run();

    const result = resolveAgentMentionReferences(db, "p1", "use @[asset:dst_pose]");

    expect(result.text).toContain("pose prompt");
    expect(result.files).toEqual([
      {
        localRef: toDataRef(derivedPath),
        filename: "derived.png",
        mediaType: "image/png",
        sourceKind: "asset_mention",
        sourceId: "dst_pose",
      },
    ]);
  });
});
