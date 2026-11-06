import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets, createDb, derivedAssets, runMigrations, toDataRef } from "@muvka/db";
import { describe, expect, it } from "vitest";
import { resolveAgentMentionReferences } from "./agentReferenceInputs";

function makeDb() {
  const root = mkdtempSync(join(tmpdir(), "mal-agent-ref-inputs-"));
  process.env.MUVKA_DATA_DIR = root;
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

  function seedAsset(db: ReturnType<typeof makeDb>["db"], id: string, name: string) {
    db.insert(assets)
      .values({
        id,
        projectId: "p1",
        type: "character",
        name,
        description: `${name} description`,
        prompt: `${name} prompt`,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  function seedDerived(db: ReturnType<typeof makeDb>["db"], id: string, name: string) {
    db.insert(derivedAssets)
      .values({
        id,
        projectId: "p1",
        baseAssetId: "ast_hero",
        kind: "pose",
        name,
        prompt: `${name} prompt`,
        createdAt: 1,
      })
      .run();
  }

  it("按 id 在两张表精确查，不按前缀猜表：das_ 前缀的衍生资产 id 也能命中", () => {
    const { db } = makeDb();
    seedAsset(db, "ast_hero", "Hero");
    seedDerived(db, "das_pose", "Pose");

    const result = resolveAgentMentionReferences(db, "p1", "use @[asset:das_pose]");

    expect(result.text).toContain("Pose prompt");
    expect(result.text).not.toContain("Unresolved");
  });

  it("名称只接受精确且唯一的命中，子串不再模糊匹配", () => {
    const { db } = makeDb();
    seedAsset(db, "ast_hero", "Hero");
    seedAsset(db, "ast_hall", "Grand Hall");

    const exact = resolveAgentMentionReferences(db, "p1", "@[asset:Grand Hall]");
    expect(exact.text).toContain("Grand Hall prompt");

    const partial = resolveAgentMentionReferences(db, "p1", "@[asset:Hall]");
    expect(partial.text).toContain("[Unresolved mention: Hall]");
    expect(partial.text).not.toContain("Grand Hall prompt");
  });

  it("同名多个（含跨资产与衍生资产）不猜，写未解析", () => {
    const { db } = makeDb();
    seedAsset(db, "ast_hero", "Hero");
    seedAsset(db, "ast_hero2", "Twin");
    seedDerived(db, "dst_twin", "Twin");

    const result = resolveAgentMentionReferences(db, "p1", "@[asset:Twin]");

    expect(result.text).toContain("[Unresolved mention: Twin]");
    expect(result.text).not.toContain("Twin prompt");
    expect(result.files).toEqual([]);
  });

  it("名称命中衍生资产且唯一时按衍生资产解析；他人项目的 id 不命中", () => {
    const { db } = makeDb();
    seedAsset(db, "ast_hero", "Hero");
    seedDerived(db, "dst_pose", "Running Pose");

    expect(resolveAgentMentionReferences(db, "p1", "@[asset:Running Pose]").text).toContain(
      "Running Pose prompt",
    );
    expect(resolveAgentMentionReferences(db, "p2", "@[asset:ast_hero]").text).toContain(
      "[Unresolved mention: ast_hero]",
    );
  });
});
