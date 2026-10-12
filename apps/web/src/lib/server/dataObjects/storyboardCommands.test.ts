import { join } from "node:path";
import {
  assets,
  createDb,
  derivedAssets,
  projects,
  runMigrations,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  users,
} from "@markartland/db";
import { storyboardRowInputToWriteRow } from "@markartland/shared";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  deleteStoryboards,
  replaceStoryboardAssetRefs,
  writeStoryboards,
} from "./storyboardCommands";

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
    .values([
      {
        id: "scene_1",
        projectId: "prj_1",
        type: "scene",
        name: "Station",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "prop_1",
        projectId: "prj_1",
        type: "prop",
        name: "Key",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "ast_2",
        projectId: "prj_1",
        type: "character",
        name: "Other",
        createdAt: 1,
        updatedAt: 1,
      },
    ])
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
  db.insert(derivedAssets)
    .values({
      id: "das_wrong",
      projectId: "prj_1",
      baseAssetId: "ast_2",
      kind: "outfit",
      name: "Wrong Coat",
      createdAt: 1,
    })
    .run();
  db.insert(scriptEpisodes)
    .values({
      id: "ep_1",
      projectId: "prj_1",
      episode: 1,
      name: "Episode 1",
      createdAt: 1,
      updatedAt: 1,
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
  function structuredRow(overrides: Record<string, unknown> = {}) {
    return storyboardRowInputToWriteRow({
      sceneNo: 1,
      order: 0,
      durationSec: 3,
      trackId: null,
      shotSize: "medium",
      cameraMovement: "push_in",
      lighting: "Night exterior, rain, station lamps",
      cameraPosition: "Eye level, facing the entrance",
      axisNote: "",
      visualPrompt: "Hero enters the station",
      videoDescription: "slow push",
      subtitle: "",
      scene: "Station",
      characterAction: "enters",
      soundEffects: [],
      emotion: "alert",
      associatedAssetsIds: ["scene_1", "das_1", "prop_1"],
      sceneAssetId: "scene_1",
      characterBindings: [
        {
          characterAssetId: "ast_1",
          effectiveAssetId: "das_1",
          effectiveAssetKind: "derived_asset",
          stateNote: "coat",
        },
      ],
      propAssetIds: ["prop_1"],
      blocking: {
        version: 1,
        stage: { widthM: 10, depthM: 8 },
        actors: [{ id: "hero", assetId: "das_1", label: "Hero", x: 1, y: 2, facingDeg: 90 }],
        camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
      },
      continuityState: {
        version: 1,
        timeOfDay: "night",
        weather: "rain",
        characters: [
          {
            characterAssetId: "ast_1",
            costume: { assetId: "das_1", description: "coat" },
            injury: "",
            heldPropAssetIds: ["prop_1"],
          },
        ],
        predecessorStoryboardId: null,
        allowedChanges: [],
      },
      ...overrides,
    });
  }

  it("atomically persists structured state, blocking and ordered scene/character/prop joins", () => {
    const db = fixture();
    const row = structuredRow();
    expect(writeStoryboards(db, context, { id: "ep_1", episode: 1 }, [row], true)).toMatchObject({
      ok: true,
    });
    const board = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "ep_1"))
      .get()!;
    expect(board.blocking).toMatchObject({ version: 1, actors: [{ assetId: "das_1" }] });
    expect(board.videoDesc).toMatchObject({
      continuityState: { version: 1, timeOfDay: "night", weather: "rain" },
    });
    expect(
      db
        .select({
          assetId: storyboardAssets.assetId,
          assetKind: storyboardAssets.assetKind,
          order: storyboardAssets.order,
        })
        .from(storyboardAssets)
        .where(eq(storyboardAssets.storyboardId, board.id))
        .orderBy(asc(storyboardAssets.order))
        .all(),
    ).toEqual([
      { assetId: "scene_1", assetKind: "asset", order: 0 },
      { assetId: "das_1", assetKind: "derived_asset", order: 1 },
      { assetId: "prop_1", assetKind: "asset", order: 2 },
    ]);
    expect(writeStoryboards(db, context, { id: "ep_1", episode: 1 }, [row], true)).toMatchObject({
      ok: true,
    });
    expect(db.select().from(storyboardAssets).all()).toHaveLength(3);
  });

  it("写库成功后随结果带出规划警示（D-319，只读）：台词放不下 3 秒的镜头", () => {
    const db = fixture();
    const lines = Array.from({ length: 4 }, () => ({
      characterAssetId: "ast_1",
      speaker: "Hero",
      line: "这是一句相当长的台词用来占满镜头时间",
      kind: "dialogue",
    }));

    const written = writeStoryboards(
      db,
      context,
      { id: "ep_1", episode: 1 },
      [structuredRow({ dialogue: lines })],
      true,
    );

    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.value.planFindings.map((finding) => finding.code)).toContain(
      "dialogue_overflow",
    );
  });

  it.each([
    ["wrong scene type", { sceneAssetId: "ast_1" }],
    [
      "foreign scene",
      { sceneAssetId: "ast_foreign", associatedAssetsIds: ["ast_foreign", "das_1", "prop_1"] },
    ],
    [
      "wrong derived base",
      {
        characterBindings: [
          {
            characterAssetId: "ast_1",
            effectiveAssetId: "das_wrong",
            effectiveAssetKind: "derived_asset",
            stateNote: "",
          },
        ],
        associatedAssetsIds: ["scene_1", "das_wrong", "prop_1"],
      },
    ],
    ["wrong prop type", { propAssetIds: ["ast_1"] }],
  ])("rejects %s without deleting the existing storyboard", (_label, overrides) => {
    const db = fixture();
    expect(
      writeStoryboards(db, context, { id: "ep_1", episode: 1 }, [structuredRow()], true),
    ).toMatchObject({ ok: true });
    const before = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "ep_1"))
      .get();
    expect(
      writeStoryboards(db, context, { id: "ep_1", episode: 1 }, [structuredRow(overrides)], true),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, "ep_1")).get()?.id,
    ).toBe(before?.id);
    expect(db.select().from(storyboardAssets).all()).toHaveLength(3);
  });

  it("rejects blocking actors that do not match an effective character", () => {
    const db = fixture();
    const bad = structuredRow({
      blocking: {
        version: 1,
        stage: { widthM: 10, depthM: 8 },
        actors: [{ id: "unknown", assetId: "ast_2", label: "Other", x: 1, y: 2, facingDeg: 90 }],
        camera: { x: 0, y: 0, heightM: 1.5, facingDeg: 0, shotSize: "medium", endPose: null },
      },
    });
    expect(writeStoryboards(db, context, { id: "ep_1", episode: 1 }, [bad], true)).toMatchObject({
      ok: false,
      code: "invalid_relation",
    });
    expect(
      db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, "ep_1")).all(),
    ).toHaveLength(0);
  });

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

  it("writes the scene first so the first two joins are the required visual references", () => {
    const db = fixture();
    const refs = [
      { assetId: "prop_1", assetKind: "asset" as const },
      { assetId: "das_1", assetKind: "derived_asset" as const },
      { assetId: "scene_1", assetKind: "asset" as const },
    ];
    expect(replaceStoryboardAssetRefs(db, context, "stb_1", refs)).toMatchObject({ ok: true });
    const ordered = ["scene_1", "das_1", "prop_1"];
    expect(
      db
        .select({ assetId: storyboardAssets.assetId })
        .from(storyboardAssets)
        .orderBy(asc(storyboardAssets.order))
        .all()
        .map((row) => row.assetId),
    ).toEqual(ordered);
    expect(
      db.select().from(storyboards).where(eq(storyboards.id, "stb_1")).get()?.relatedAssetIds,
    ).toEqual(ordered);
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
