/**
 * 批量术语替换（`projectTextReplace.ts`）：只替换选中的匹配、经领域命令写回、整体回滚、
 * 逐字节撤销与冲突拒绝、下游影响只读报告。
 */
import { join } from "node:path";
import {
  assets,
  chapterEvents,
  chapters,
  characterBios,
  createDb,
  episodeOutlines,
  novels,
  projects,
  runMigrations,
  scriptWorkspaces,
  storyboards,
  users,
  versionSnapshots,
  videoTrackStoryboards,
  videoTracks,
  worldbuilding,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { TextReplaceError, searchProjectText } from "../projectTextSearch";
import {
  applyProjectTextReplacement,
  listProjectTextReplacements,
  undoProjectTextReplacement,
} from "./projectTextReplace";

const OPTIONS = { caseSensitive: false, wholeWord: false };

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "h", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  db.insert(novels)
    .values({ id: "nvl_1", projectId: "prj_1", title: "Book", createdAt: 1, updatedAt: 1 } as never)
    .run();
  db.insert(chapters)
    .values({
      id: "chp_1",
      novelId: "nvl_1",
      projectId: "prj_1",
      index: 0,
      title: "Mia at night",
      content: "Mia walked. Mia sat. @[asset:Mia] stays.",
      wordCount: 5,
      createdAt: 1,
    } as never)
    .run();
  db.insert(chapterEvents)
    .values({
      id: "evt_1",
      projectId: "prj_1",
      chapterId: "chp_1",
      order: 0,
      chapterTitle: "Mia at night",
      characters: ["Mia", "Tom"],
      coreEvent: "Mia meets Tom",
    } as never)
    .run();
  db.insert(scriptWorkspaces)
    .values({
      id: "sw_skel",
      projectId: "prj_1",
      kind: "skeleton",
      content: "Mia arc",
      structured: {},
      version: 2,
      updatedAt: 1,
    } as never)
    .run();
  db.insert(storyboards)
    .values({
      id: "stb_1",
      projectId: "prj_1",
      episode: 3,
      order: 0,
      visualPrompt: "Close up of Mia",
      subtitle: "Mia: hello",
      videoDesc: { visual: "Mia smiles", dialogue: [{ speaker: "Mia", line: "Hello Mia" }] },
      imagePath: "img/1.png",
      audioPath: "aud/1.wav",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  db.insert(assets)
    .values([
      {
        id: "ast_1",
        projectId: "prj_1",
        type: "character",
        name: "Mia",
        prompt: "Mia portrait",
        generatedImagePath: "img/a.png",
        createdAt: 1,
        updatedAt: 1,
      },
    ] as never)
    .run();
  db.insert(videoTracks)
    .values({
      id: "trk_1",
      projectId: "prj_1",
      order: 0,
      prompt: "Mia dances",
      selectedCandidateId: "cnd_1",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  db.insert(videoTrackStoryboards)
    .values({
      id: "vts_1",
      projectId: "prj_1",
      videoTrackId: "trk_1",
      storyboardId: "stb_1",
      order: 0,
    })
    .run();
  return db;
}

type TestDb = ReturnType<typeof makeDb>;

function context(extra: { expectedVersion?: number } = {}) {
  return {
    projectId: "prj_1",
    actor: "user" as const,
    source: "api" as const,
    operationId: "op_replace",
    ...extra,
  };
}

/** 用搜索读模型生成「全选」的替换选择，和路由预览 → 提交的真实路径一致。 */
function selectAll(db: TestDb, find = "Mia", filter: (objectId: string) => boolean = () => true) {
  const result = searchProjectText(db, "prj_1", { find, options: OPTIONS });
  return result.items
    .filter((item) => !item.blocked && item.fields.length > 0 && filter(item.objectId))
    .map((item) => ({
      objectKind: item.objectKind,
      objectId: item.objectId,
      sourceHash: item.sourceHash,
      fields: item.fields.map((field) => ({ ref: field.ref, matchIndexes: "all" as const })),
    }));
}

function replace(db: TestDb, selections: ReturnType<typeof selectAll>, replacement = "Lina") {
  return applyProjectTextReplacement(db, context(), {
    find: "Mia",
    replace: replacement,
    options: OPTIONS,
    selections,
  });
}

function catchError(run: () => unknown): TextReplaceError {
  try {
    run();
  } catch (error) {
    if (error instanceof TextReplaceError) return error;
    throw error;
  }
  throw new Error("expected TextReplaceError");
}

describe("applyProjectTextReplacement (D-614)", () => {
  it("applies selected matches only, writes through domain commands and leaves asset mention tokens intact", () => {
    const db = makeDb();
    const selections = selectAll(db, "Mia", (id) => id === "chp_1" || id === "ast_1");
    // 章节正文有两处命中，只选第一处
    const chapter = selections.find((item) => item.objectId === "chp_1");
    const content = chapter?.fields.find((field) => field.ref.fieldId === "content");
    if (!content) throw new Error("content field missing");
    content.matchIndexes = [0] as never;

    const result = replace(db, selections);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.objects).toBe(2);
    expect(result.value.batchId).toMatch(/^trb_/);

    const row = db.select().from(chapters).where(eq(chapters.id, "chp_1")).get();
    expect(row?.content).toBe("Lina walked. Mia sat. @[asset:Mia] stays.");
    expect(row?.title).toBe("Lina at night");
    // 命令层同步重算字数
    expect(row?.wordCount).toBe(row?.content.length);
    expect(db.select().from(assets).where(eq(assets.id, "ast_1")).get()?.name).toBe("Lina");
    // 没选的对象不变
    expect(db.select().from(storyboards).get()?.visualPrompt).toBe("Close up of Mia");
    expect(result.changes.length).toBeGreaterThan(0);
  });

  it("replaces documents with expectedVersion and keeps their old content as a version record", () => {
    const db = makeDb();
    const result = replace(
      db,
      selectAll(db, "Mia", (id) => id === "sw_skel"),
    );
    expect(result.ok).toBe(true);
    const row = db.select().from(scriptWorkspaces).get();
    expect(row?.content).toBe("Lina arc");
    expect(row?.version).toBe(3);
    const kinds = db
      .select()
      .from(versionSnapshots)
      .all()
      .map((snapshot) => snapshot.objectKind);
    expect(kinds).toContain("workspace:skeleton");
    expect(kinds).toContain("text_replacement");
  });

  it("fails atomically with replace_source_changed when any target changed after preview", () => {
    const db = makeDb();
    const selections = selectAll(db);
    db.update(assets).set({ prompt: "Mia edited by someone" }).run();

    const error = catchError(() => replace(db, selections));
    expect(error.code).toBe("replace_source_changed");
    expect(error.details).toMatchObject({
      targets: [expect.objectContaining({ objectId: "ast_1" })],
    });
    // 一行不写
    expect(db.select().from(chapters).get()?.title).toBe("Mia at night");
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
  });

  it("rolls back everything when one command rejects (name would become empty)", () => {
    const db = makeDb();
    const selections = selectAll(db);
    // 查找词等于整个资产名、替换为空：命令层边界拒绝，前面已写的对象必须回滚
    const result = () =>
      applyProjectTextReplacement(db, context(), {
        find: "Mia",
        replace: "",
        options: OPTIONS,
        selections,
      });
    const error = catchError(result);
    expect(error.code).toBe("replace_target_rejected");
    expect(error.details).toMatchObject({ target: { objectKind: "asset" }, code: "invalid_input" });
    expect(db.select().from(chapters).get()?.title).toBe("Mia at night");
    expect(db.select().from(storyboards).get()?.visualPrompt).toBe("Close up of Mia");
    expect(db.select().from(versionSnapshots).all()).toHaveLength(0);
  });

  it("rejects empty selections, no-op replacements and busy or blocked targets", () => {
    const db = makeDb();
    expect(catchError(() => replace(db, [])).code).toBe("replace_no_selection");
    expect(catchError(() => replace(db, selectAll(db), "Mia")).code).toBe("replace_noop");
    const selections = selectAll(db);
    db.update(storyboards).set({ generationState: "generating" }).run();
    expect(catchError(() => replace(db, selections)).code).toBe("replace_targets_busy");
  });

  it("does not leak across projects", () => {
    const db = makeDb();
    const selections = selectAll(db, "Mia", (id) => id === "ast_1");
    const error = catchError(() =>
      applyProjectTextReplacement(
        db,
        { ...context(), projectId: "prj_2" },
        { find: "Mia", replace: "Lina", options: OPTIONS, selections },
      ),
    );
    expect(error.code).toBe("replace_source_changed");
    expect(db.select().from(assets).get()?.name).toBe("Mia");
  });
});

describe("undoProjectTextReplacement (D-615)", () => {
  it("preserves a confirmed chapter event through replacement and undo", () => {
    const db = makeDb();
    db.update(chapterEvents)
      .set({ confirmState: "confirmed", confirmedAt: 1234, sourceQuote: "Mia speaks" })
      .run();
    const applied = replace(
      db,
      selectAll(db, "Mia", (id) => id === "evt_1"),
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) throw new Error("apply failed");
    expect(db.select().from(chapterEvents).get()).toMatchObject({
      coreEvent: "Lina meets Tom",
      sourceQuote: "Lina speaks",
      confirmState: "confirmed",
      confirmedAt: 1234,
    });
    expect(undoProjectTextReplacement(db, context(), applied.value.batchId).ok).toBe(true);
    expect(db.select().from(chapterEvents).get()).toMatchObject({
      coreEvent: "Mia meets Tom",
      sourceQuote: "Mia speaks",
      confirmState: "confirmed",
      confirmedAt: 1234,
    });
  });

  /** 故事 bible 三域夹具：登记文本字段里埋 "Mia"，登记外字段（gender/updatedAt/episode…）留类型各异的原值。 */
  function seedStoryBibleRows(db: TestDb) {
    db.insert(characterBios)
      .values({
        id: "chr_1",
        projectId: "prj_1",
        name: "Mia",
        gender: "female",
        age: "17",
        identity: "detective",
        personality: "stubborn",
        appearance: "red coat",
        arc: "Mia grows",
        speechStyle: "terse",
        bio: "Mia grew up alone",
      } as never)
      .run();
    db.insert(worldbuilding)
      .values({
        id: "wld_1",
        projectId: "prj_1",
        title: "Mia City",
        category: "location",
        content: "Mia City is rainy",
        updatedAt: 42,
      } as never)
      .run();
    db.insert(episodeOutlines)
      .values({
        id: "eps_1",
        projectId: "prj_1",
        episode: 1,
        title: "Mia arrives",
        summary: "Mia lands in the city",
        hook: "Mia sees the letter",
        paywallPoint: true,
        coveredEventIds: ["evt_1"],
        durationSec: 120,
      } as never)
      .run();
  }

  it("undo restores story-bible rows (character bio, worldbuilding, episode outline) byte-for-byte", () => {
    const db = makeDb();
    seedStoryBibleRows(db);
    const original = {
      bio: db.select().from(characterBios).get(),
      world: db.select().from(worldbuilding).get(),
      outline: db.select().from(episodeOutlines).get(),
    };
    const applied = replace(
      db,
      selectAll(db, "Mia", (objectId) => ["chr_1", "wld_1", "eps_1"].includes(objectId)),
    );
    if (!applied.ok) throw new Error(`apply failed: ${JSON.stringify(applied)}`);
    expect(db.select().from(characterBios).get()?.name).toBe("Lina");
    expect(db.select().from(worldbuilding).get()?.title).toBe("Lina City");
    expect(db.select().from(episodeOutlines).get()?.summary).toBe("Lina lands in the city");

    const undone = undoProjectTextReplacement(db, context(), applied.value.batchId);
    expect(undone.ok).toBe(true);
    expect(db.select().from(characterBios).get()).toEqual(original.bio);
    expect(db.select().from(worldbuilding).get()).toEqual(original.world);
    expect(db.select().from(episodeOutlines).get()).toEqual(original.outline);
  });

  it("undo restores every replaced field byte-for-byte and appends an undo record", () => {
    const db = makeDb();
    const original = {
      chapter: db.select().from(chapters).get(),
      storyboard: db.select().from(storyboards).get(),
      asset: db.select().from(assets).get(),
      workspace: db.select().from(scriptWorkspaces).get(),
    };
    const applied = replace(db, selectAll(db));
    if (!applied.ok) throw new Error("apply failed");
    expect(db.select().from(chapters).get()?.title).toBe("Lina at night");

    const undone = undoProjectTextReplacement(db, context(), applied.value.batchId);
    expect(undone.ok).toBe(true);
    expect(db.select().from(chapters).get()?.title).toBe(original.chapter?.title);
    expect(db.select().from(chapters).get()?.content).toBe(original.chapter?.content);
    expect(db.select().from(storyboards).get()?.videoDesc).toEqual(original.storyboard?.videoDesc);
    expect(db.select().from(storyboards).get()?.subtitle).toBe(original.storyboard?.subtitle);
    expect(db.select().from(assets).get()?.name).toBe(original.asset?.name);
    expect(db.select().from(scriptWorkspaces).get()?.content).toBe(original.workspace?.content);

    const records = db
      .select()
      .from(versionSnapshots)
      .where(eq(versionSnapshots.objectId, applied.value.batchId))
      .all();
    expect(records.map((record) => [record.version, record.note])).toEqual([
      [1, "apply"],
      [2, "undo"],
    ]);
  });

  it("undo refuses with replace_undo_conflict when a field was edited afterwards and writes nothing", () => {
    const db = makeDb();
    const applied = replace(db, selectAll(db));
    if (!applied.ok) throw new Error("apply failed");
    db.update(assets).set({ name: "Lina Prime" }).run();

    const error = catchError(() =>
      undoProjectTextReplacement(db, context(), applied.value.batchId),
    );
    expect(error.code).toBe("replace_undo_conflict");
    expect(error.details).toMatchObject({
      conflicts: [expect.objectContaining({ objectId: "ast_1", reason: "target_modified" })],
    });
    expect(db.select().from(chapters).get()?.title).toBe("Lina at night");
    expect(
      db
        .select()
        .from(versionSnapshots)
        .where(eq(versionSnapshots.objectId, applied.value.batchId))
        .all(),
    ).toHaveLength(1);
  });

  it("reports deleted objects as target_missing conflicts", () => {
    const db = makeDb();
    const applied = replace(
      db,
      selectAll(db, "Mia", (id) => id === "ast_1" || id === "trk_1"),
    );
    if (!applied.ok) throw new Error("apply failed");
    db.delete(videoTrackStoryboards).run();
    db.delete(videoTracks).run();
    const error = catchError(() =>
      undoProjectTextReplacement(db, context(), applied.value.batchId),
    );
    expect(error.details).toMatchObject({
      conflicts: [expect.objectContaining({ objectId: "trk_1", reason: "target_missing" })],
    });
  });

  it("second undo returns replace_already_undone and unknown batches are not_found", () => {
    const db = makeDb();
    const applied = replace(db, selectAll(db));
    if (!applied.ok) throw new Error("apply failed");
    expect(undoProjectTextReplacement(db, context(), applied.value.batchId).ok).toBe(true);
    expect(
      catchError(() => undoProjectTextReplacement(db, context(), applied.value.batchId)).code,
    ).toBe("replace_already_undone");
    const missing = undoProjectTextReplacement(db, context(), "trb_missing");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe("not_found");
  });

  it("lists batches with status and without the before text", () => {
    const db = makeDb();
    const applied = replace(db, selectAll(db));
    if (!applied.ok) throw new Error("apply failed");
    expect(listProjectTextReplacements(db, "prj_1")[0]).toMatchObject({
      batchId: applied.value.batchId,
      find: "Mia",
      replace: "Lina",
      status: "applied",
    });
    undoProjectTextReplacement(db, context(), applied.value.batchId);
    const [listed] = listProjectTextReplacements(db, "prj_1");
    expect(listed?.status).toBe("undone");
    expect(JSON.stringify(listed)).not.toContain("Close up of Mia");
    expect(listProjectTextReplacements(db, "prj_2")).toEqual([]);
  });
});

describe("computeDownstreamImpact (D-616)", () => {
  it("reports dialogue audio, storyboard image, video and asset image impacts without changing any state column", () => {
    const db = makeDb();
    const before = {
      storyboard: db.select().from(storyboards).get(),
      track: db.select().from(videoTracks).get(),
      asset: db.select().from(assets).get(),
    };
    const applied = replace(db, selectAll(db));
    if (!applied.ok) throw new Error("apply failed");

    const statuses = applied.value.downstream.map((entry) => `${entry.status}:${entry.objectId}`);
    expect(statuses).toEqual(
      expect.arrayContaining([
        "dialogue_audio_outdated:stb_1",
        "storyboard_image_outdated:stb_1",
        "video_outdated:trk_1",
        "asset_image_outdated:ast_1",
        "chapter_events_outdated:chp_1",
      ]),
    );
    // 只读：状态与产物列不变
    const storyboard = db.select().from(storyboards).get();
    expect(storyboard?.imagePath).toBe(before.storyboard?.imagePath);
    expect(storyboard?.audioPath).toBe(before.storyboard?.audioPath);
    expect(db.select().from(videoTracks).get()?.selectedCandidateId).toBe(
      before.track?.selectedCandidateId,
    );
    expect(db.select().from(assets).get()?.generatedImagePath).toBe(
      before.asset?.generatedImagePath,
    );
    expect(db.select().from(chapterEvents).all()).toHaveLength(1);
  });
});
