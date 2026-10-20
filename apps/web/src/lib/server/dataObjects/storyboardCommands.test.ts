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
} from "@muvka/db";
import { storyboardRowInputToWriteRow } from "@muvka/shared";
import { asc, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  createStoryboard,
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
  it("rounds a fractional duration when creating a single row", () => {
    const db = fixture();
    const result = createStoryboard(db, context, {
      order: 5,
      durationSec: 5.66,
      scriptEpisodeId: "ep_1",
    });
    expect(result).toMatchObject({ ok: true, value: { durationSec: 5.7 } });
  });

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

  it("生成初稿台词超时在写入前返回证据，修订后才成功且保留台词", () => {
    const db = fixture();
    const episode = { id: "ep_1", episode: 1 };
    const original = writeStoryboards(db, context, episode, [structuredRow()], true);
    expect(original.ok).toBe(true);
    const before = db.select().from(storyboards).all();
    const agent = { ...context, actor: "agent" as const, source: "agent_tool" as const };
    const dialogue = [
      {
        characterAssetId: "ast_1",
        speaker: "Hero",
        line: "请你现在立刻离开这里不要再回头看我也不要告诉任何人",
        kind: "dialogue",
      },
    ];
    const rejected = writeStoryboards(db, agent, episode, [structuredRow({ dialogue })], true);
    expect(rejected).toMatchObject({
      ok: false,
      code: "invalid_input",
      details: {
        planFindings: [
          expect.objectContaining({
            code: "dialogue_overflow",
            shotIds: ["rows[0]"],
            detail: expect.objectContaining({ needMs: expect.any(Number), clipMs: 5167 }),
          }),
        ],
        repairHints: expect.any(Array),
      },
    });
    expect(db.select().from(storyboards).all()).toEqual(before);
    const accepted = writeStoryboards(
      db,
      agent,
      episode,
      [structuredRow({ durationSec: 7, dialogue })],
      true,
    );
    expect(accepted).toMatchObject({ ok: true, value: { planFindings: [] } });
    const saved = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "ep_1"))
      .get()!;
    expect(saved.videoDesc.dialogue).toEqual(dialogue);
    expect(saved.durationSec).toBe(7);
  });

  it("生成时同场多人对话缺少覆盖镜头必须修订，不能当成功返回", () => {
    const db = fixture();
    const result = writeStoryboards(
      db,
      { ...context, actor: "agent" },
      { id: "ep_1", episode: 1 },
      [
        structuredRow({
          durationSec: 7,
          dialogue: [
            { characterAssetId: "ast_1", speaker: "Hero", line: "走吧", kind: "dialogue" },
            { characterAssetId: "ast_2", speaker: "Other", line: "等我", kind: "dialogue" },
          ],
          characterBindings: [
            {
              characterAssetId: "ast_1",
              effectiveAssetId: "das_1",
              effectiveAssetKind: "derived_asset",
              stateNote: "coat",
            },
            { characterAssetId: "ast_2", effectiveAssetKind: "asset", stateNote: "" },
          ],
          associatedAssetsIds: ["scene_1", "das_1", "ast_2", "prop_1"],
          axisNote: "Hero left, Other right; camera stays on the entrance side",
        }),
      ],
      true,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "invalid_input",
      details: {
        planFindings: expect.arrayContaining([
          expect.objectContaining({ code: "no_reverse_shot" }),
        ]),
      },
    });
    expect(
      db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, "ep_1")).all(),
    ).toEqual([]);
  });

  it("生成时分镜总时长超过目标返回容量证据，不写入分镜", () => {
    const db = fixture();
    db.update(scriptEpisodes)
      .set({ content: "字".repeat(1800) })
      .where(eq(scriptEpisodes.id, "ep_1"))
      .run();
    db.update(projects).set({ episodeDurationSec: 30 }).where(eq(projects.id, "prj_1")).run();
    const result = writeStoryboards(
      db,
      { ...context, actor: "agent" },
      { id: "ep_1", episode: 1 },
      Array.from({ length: 7 }, (_, order) => structuredRow({ order, durationSec: 5.2 })),
      true,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "invalid_input",
      details: {
        planFindings: expect.arrayContaining([
          expect.objectContaining({
            code: "script_density",
            detail: expect.objectContaining({ plannedDurationMs: 36400, durationSec: 30 }),
          }),
        ]),
      },
    });
    expect(
      db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, "ep_1")).all(),
    ).toEqual([]);
  });

  it("动作描述很长但实际镜头与台词可容纳时，不因全文字数误拦生成", () => {
    const db = fixture();
    db.update(scriptEpisodes)
      .set({ content: "字".repeat(1800) })
      .where(eq(scriptEpisodes.id, "ep_1"))
      .run();
    const result = writeStoryboards(
      db,
      { ...context, actor: "agent" },
      { id: "ep_1", episode: 1 },
      [structuredRow()],
      true,
    );
    expect(result).toMatchObject({ ok: true, value: { planFindings: [] } });
  });

  it("换装衍生角色参考能满足画内说话人引用，候选与落库检查一致", () => {
    const db = fixture();
    const result = writeStoryboards(
      db,
      { ...context, actor: "agent" },
      { id: "ep_1", episode: 1 },
      [
        structuredRow({
          durationSec: 7,
          dialogue: [
            { characterAssetId: "ast_1", speaker: "Hero", line: "你好", kind: "dialogue" },
          ],
        }),
      ],
      true,
    );
    expect(result).toMatchObject({ ok: true, value: { planFindings: [] } });
  });

  it("定向修订检查未覆盖的既有镜头，整集重建则只检查新的全集", () => {
    const db = fixture();
    const episode = { id: "ep_1", episode: 1 };
    const dialogue = [
      { characterAssetId: "ast_1", speaker: "Hero", line: "长".repeat(60), kind: "dialogue" },
    ];
    expect(
      writeStoryboards(
        db,
        context,
        episode,
        [structuredRow(), structuredRow({ order: 1, dialogue })],
        true,
      ).ok,
    ).toBe(true);
    const before = db
      .select()
      .from(storyboards)
      .where(eq(storyboards.scriptEpisodeId, "ep_1"))
      .orderBy(asc(storyboards.order))
      .all();
    const agent = { ...context, actor: "agent" as const };
    const partial = writeStoryboards(
      db,
      agent,
      episode,
      [{ ...structuredRow(), id: before[0]!.id }],
      false,
    );
    expect(partial).toMatchObject({
      ok: false,
      details: {
        planFindings: expect.arrayContaining([
          expect.objectContaining({ code: "dialogue_overflow", shotIds: [before[1]!.id] }),
        ]),
      },
    });
    expect(
      db
        .select()
        .from(storyboards)
        .where(eq(storyboards.scriptEpisodeId, "ep_1"))
        .orderBy(asc(storyboards.order))
        .all(),
    ).toEqual(before);
    expect(writeStoryboards(db, agent, episode, [structuredRow()], true)).toMatchObject({
      ok: true,
      value: { planFindings: [] },
    });
    expect(
      db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, "ep_1")).all(),
    ).toHaveLength(1);
  });

  it("重复槽位按最终写入结果检查，不能借被覆盖的过肩镜头通过自检", () => {
    const db = fixture();
    const row = structuredRow({
      durationSec: 7,
      characterBindings: [
        {
          characterAssetId: "ast_1",
          effectiveAssetId: "das_1",
          effectiveAssetKind: "derived_asset",
          stateNote: "coat",
        },
        { characterAssetId: "ast_2", effectiveAssetKind: "asset", stateNote: "" },
      ],
      associatedAssetsIds: ["scene_1", "das_1", "ast_2", "prop_1"],
      axisNote: "Hero left; Other right",
      dialogue: [
        { characterAssetId: "ast_1", speaker: "Hero", line: "走吧", kind: "dialogue" },
        { characterAssetId: "ast_2", speaker: "Other", line: "等我", kind: "dialogue" },
      ],
    });
    const overwritten = {
      ...row,
      videoDesc: { ...(row.videoDesc as object), cameraPosition: "过肩，望向 Hero" },
    };
    const result = writeStoryboards(
      db,
      { ...context, actor: "agent" },
      { id: "ep_1", episode: 1 },
      [overwritten, row, { ...row, order: 1 }],
      true,
    );
    expect(result).toMatchObject({
      ok: false,
      details: {
        planFindings: expect.arrayContaining([
          expect.objectContaining({ code: "no_reverse_shot", shotIds: ["rows[1]", "rows[2]"] }),
        ]),
      },
    });
    expect(
      db.select().from(storyboards).where(eq(storyboards.scriptEpisodeId, "ep_1")).all(),
    ).toEqual([]);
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
