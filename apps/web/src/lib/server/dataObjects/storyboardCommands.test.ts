import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  projects,
  runMigrations,
  storyboardAssets,
  storyboards,
  users,
} from "@markartland/db";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { deleteStoryboards, replaceStoryboardAssetRefs } from "./storyboardCommands";

function fixture() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"])
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(assets)
    .values({
      id: "ast_foreign",
      projectId: "prj_2",
      type: "character",
      name: "Foreign",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(derivedAssets)
    .values({
      id: "das_1",
      projectId: "prj_1",
      baseAssetId: "ast_1",
      kind: "outfit",
      name: "Coat",
      createdAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({ id: "stb_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
    .run();
  return db;
}
const context = {
  projectId: "prj_1",
  actor: "user" as const,
  source: "canvas" as const,
  operationId: "op_storyboard",
};

describe("storyboard relation commands", () => {
  it("deduplicates base and derived refs and projects their order", () => {
    const db = fixture();
    const refs = [
      { assetId: "das_1", assetKind: "derived_asset" as const },
      { assetId: "ast_1", assetKind: "asset" as const },
      { assetId: "das_1", assetKind: "derived_asset" as const },
    ];
    expect(replaceStoryboardAssetRefs(db, context, "stb_1", refs)).toMatchObject({
      ok: true,
      value: { count: 2 },
    });
    expect(
      db
        .select({ assetId: storyboardAssets.assetId, order: storyboardAssets.order })
        .from(storyboardAssets)
        .orderBy(asc(storyboardAssets.order))
        .all(),
    ).toEqual([
      { assetId: "das_1", order: 0 },
      { assetId: "ast_1", order: 1 },
    ]);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "stb_1")).get()?.relatedAssetIds,
    ).toEqual(["das_1", "ast_1"]);
  });

  it("supports reorder and empty replace", () => {
    const db = fixture();
    replaceStoryboardAssetRefs(db, context, "stb_1", [
      { assetId: "ast_1", assetKind: "asset" },
      { assetId: "das_1", assetKind: "derived_asset" },
    ]);
    replaceStoryboardAssetRefs(db, context, "stb_1", [
      { assetId: "das_1", assetKind: "derived_asset" },
      { assetId: "ast_1", assetKind: "asset" },
    ]);
    expect(db.select().from(storyboards).get()?.relatedAssetIds).toEqual(["das_1", "ast_1"]);
    expect(replaceStoryboardAssetRefs(db, context, "stb_1", [])).toMatchObject({
      ok: true,
      value: { count: 0 },
    });
    expect(db.select().from(storyboardAssets).all()).toHaveLength(0);
  });

  it("rejects foreign endpoints without changing current refs", () => {
    const db = fixture();
    replaceStoryboardAssetRefs(db, context, "stb_1", [{ assetId: "ast_1", assetKind: "asset" }]);
    expect(
      replaceStoryboardAssetRefs(db, context, "stb_1", [
        { assetId: "ast_foreign", assetKind: "asset" },
      ]),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(db.select().from(storyboardAssets).all()).toHaveLength(1);
  });

  it("delegates deletion to the media cascade owner", () => {
    const db = fixture();
    replaceStoryboardAssetRefs(db, context, "stb_1", [{ assetId: "ast_1", assetKind: "asset" }]);
    expect(deleteStoryboards(db, context, ["stb_1"])).toMatchObject({
      ok: true,
      value: { count: 1 },
    });
    expect(db.select().from(storyboards).all()).toHaveLength(0);
    expect(db.select().from(storyboardAssets).all()).toHaveLength(0);
  });
});
