import { join } from "node:path";
import {
  createDb,
  mediaAssetVersions,
  projectSoundChoices,
  projects,
  runMigrations,
  soundLibraryEntries,
  users,
  voiceProfiles,
} from "@markartland/db";
import { describe, expect, it } from "vitest";
import {
  clearProjectSoundChoice,
  listProjectSoundChoices,
  setProjectSoundChoice,
} from "./projectSoundChoiceCommands";
import {
  listSoundEntries,
  registerSoundEntry,
  retireSoundEntry,
  setListeningReview,
} from "./soundLibraryCommands";
import {
  createVoiceProfile,
  getVoiceProfile,
  listVoiceProfiles,
  markVoiceProfileReady,
  retireVoiceProfile,
} from "./voiceProfileCommands";

function makeDb() {
  const db = createDb(":memory:");
  runMigrations(
    db,
    join(__dirname, "..", "..", "..", "..", "..", "..", "packages", "db", "drizzle"),
  );
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects).values({ id, userId: "usr_1", name: id, createdAt: 1, updatedAt: 1 }).run();
  }
  const version = (id: string, mediaKind: string) =>
    db
      .insert(mediaAssetVersions)
      .values({
        id,
        ownerUserId: "usr_1",
        dataRef: `storage/audio/${id}.wav`,
        sha256: id,
        byteLength: 10,
        mediaKind,
        mediaType: mediaKind === "audio" ? "audio/wav" : "image/png",
        createdAt: 1,
      })
      .run();
  version("mv_audio", "audio");
  version("mv_audio2", "audio");
  version("mv_image", "image");
  return db;
}
const context = (projectId = "prj_1") => ({
  projectId,
  actor: "user" as const,
  source: "api" as const,
  operationId: `op_${projectId}`,
});
const license = { kind: "own" as const, declaredByUserId: "usr_1", declaredAt: 1 };

describe("voice profile commands", () => {
  const designed = {
    name: "林晚 · 设计 1",
    sourceKind: "designed" as const,
    designInstructions: "年轻女声",
  };

  it("创建草稿，不合规入参拒绝，预设音色在项目内幂等", () => {
    const db = makeDb();
    const created = createVoiceProfile(db, context(), designed);
    expect(created).toMatchObject({
      ok: true,
      value: { state: "draft", consent: { kind: "synthetic" } },
    });
    expect(createVoiceProfile(db, context(), { name: "x", sourceKind: "designed" })).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(createVoiceProfile(db, context(), { name: "u", sourceKind: "uploaded" })).toMatchObject({
      ok: false,
      code: "invalid_input",
    });

    const preset = { name: "Vivian", sourceKind: "preset" as const, sourceVoiceId: "vivian" };
    const first = createVoiceProfile(db, context(), preset);
    const again = createVoiceProfile(db, context(), preset);
    expect(first.ok && again.ok && again.reused).toBe(true);
    expect(first.ok && again.ok && again.value.id).toBe(first.ok ? first.value.id : "");
    expect(createVoiceProfile(db, context("prj_2"), preset)).toMatchObject({ ok: true });
    expect(db.select().from(voiceProfiles).all()).toHaveLength(3);
  });

  it("定锚点后 ready；锚点必须是本库的音频版本；retired 不可再定锚", () => {
    const db = makeDb();
    const created = createVoiceProfile(db, context(), designed);
    const id = created.ok ? created.value.id : "";
    expect(
      markVoiceProfileReady(db, context(), id, {
        anchorMediaVersionId: "mv_image",
        anchorTranscript: "t",
        language: "Chinese",
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      markVoiceProfileReady(db, context(), id, {
        anchorMediaVersionId: "missing",
        anchorTranscript: "t",
        language: "Chinese",
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      markVoiceProfileReady(db, context(), id, {
        anchorMediaVersionId: "mv_audio",
        anchorTranscript: "",
        language: "Chinese",
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      markVoiceProfileReady(db, context(), id, {
        anchorMediaVersionId: "mv_audio",
        anchorTranscript: "逐字转写",
        language: "Chinese",
      }),
    ).toMatchObject({ ok: true, value: { state: "ready", anchorMediaVersionId: "mv_audio" } });
    expect(retireVoiceProfile(db, context(), id)).toMatchObject({
      ok: true,
      value: { state: "retired" },
    });
    expect(
      markVoiceProfileReady(db, context(), id, {
        anchorMediaVersionId: "mv_audio2",
        anchorTranscript: "t",
        language: "Chinese",
      }),
    ).toMatchObject({ ok: false, code: "invalid_transition" });
  });

  it("读写都带项目隔离", () => {
    const db = makeDb();
    const created = createVoiceProfile(db, context(), designed);
    const id = created.ok ? created.value.id : "";
    expect(getVoiceProfile(db, context("prj_2"), id)).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(retireVoiceProfile(db, context("prj_2"), id)).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(listVoiceProfiles(db, context("prj_2"))).toEqual([]);
    expect(listVoiceProfiles(db, context())).toHaveLength(1);
  });
});

describe("sound library commands", () => {
  const ambient = {
    mediaVersionId: "mv_audio",
    layer: "ambient" as const,
    category: "amb.room_tone",
    source: "procedural" as const,
    recipeId: "room_tone",
    recipeVersion: 1,
    license,
  };

  it("登记条目；同配方同版本幂等；音频版本与授权校验", () => {
    const db = makeDb();
    const first = registerSoundEntry(db, context(), ambient);
    expect(first).toMatchObject({
      ok: true,
      value: { qaState: "passed", listeningReview: "unreviewed", state: "active" },
    });
    const again = registerSoundEntry(db, context(), ambient);
    expect(again.ok && again.reused).toBe(true);
    expect(registerSoundEntry(db, context(), { ...ambient, recipeVersion: 2 })).toMatchObject({
      ok: true,
    });
    expect(
      registerSoundEntry(db, context(), { ...ambient, recipeId: "r2", mediaVersionId: "mv_image" }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      registerSoundEntry(db, context(), {
        ...ambient,
        recipeId: "r3",
        license: { ...license, kind: "cc_by" } as never,
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      registerSoundEntry(db, context(), {
        ...ambient,
        recipeId: "r4",
        license: { ...license, kind: "cc_by_nc" } as never,
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
  });

  it("听审、停用与列表过滤，且按项目隔离", () => {
    const db = makeDb();
    const a = registerSoundEntry(db, context(), ambient);
    const id = a.ok ? a.value.id : "";
    const sfx = registerSoundEntry(db, context(), {
      ...ambient,
      layer: "sfx",
      category: "sfx.phone_ui",
      recipeId: "phone",
      mediaVersionId: "mv_audio2",
    });
    expect(setListeningReview(db, context(), id, "approved")).toMatchObject({
      ok: true,
      value: { listeningReview: "approved" },
    });
    expect(setListeningReview(db, context("prj_2"), id, "approved")).toMatchObject({
      ok: false,
      code: "not_found",
    });
    expect(listSoundEntries(db, context(), { layer: "sfx" })).toHaveLength(1);
    expect(retireSoundEntry(db, context(), sfx.ok ? sfx.value.id : "")).toMatchObject({
      ok: true,
      value: { state: "retired" },
    });
    expect(listSoundEntries(db, context(), { state: "active" })).toHaveLength(1);
    expect(listSoundEntries(db, context("prj_2"), {})).toEqual([]);
    expect(db.select().from(soundLibraryEntries).all()).toHaveLength(2);
  });
});

describe("project sound choice commands", () => {
  function seedEntries(db: ReturnType<typeof makeDb>) {
    const bed = registerSoundEntry(db, context(), {
      mediaVersionId: "mv_audio",
      layer: "ambient",
      category: "amb.room_tone",
      source: "procedural",
      recipeId: "bed",
      recipeVersion: 1,
      license,
    });
    const music = registerSoundEntry(db, context(), {
      mediaVersionId: "mv_audio2",
      layer: "music",
      category: "music.suspense",
      source: "procedural",
      recipeId: "music",
      recipeVersion: 1,
      license,
    });
    return { bed: bed.ok ? bed.value.id : "", music: music.ok ? music.value.id : "" };
  }

  it("换床 / 换曲 / 关闭配乐都是同一目标上的覆盖写", () => {
    const db = makeDb();
    const { bed, music } = seedEntries(db);
    const bedChoice = {
      targetKind: "scene_bed" as const,
      targetKey: "会议室",
      category: "amb.room_tone",
    };
    expect(setProjectSoundChoice(db, context(), { ...bedChoice, entryId: bed })).toMatchObject({
      ok: true,
      value: { disabled: false, entryId: bed },
    });
    const musicChoice = { targetKind: "episode_music" as const, targetKey: "ep1" };
    expect(setProjectSoundChoice(db, context(), { ...musicChoice, entryId: music })).toMatchObject({
      ok: true,
    });
    expect(setProjectSoundChoice(db, context(), { ...musicChoice, entryId: null })).toMatchObject({
      ok: true,
      value: { disabled: true, entryId: null },
    });
    expect(db.select().from(projectSoundChoices).all()).toHaveLength(2);
    expect(listProjectSoundChoices(db, context())).toHaveLength(2);
    expect(clearProjectSoundChoice(db, context(), { ...musicChoice })).toMatchObject({ ok: true });
    expect(listProjectSoundChoices(db, context())).toHaveLength(1);
  });

  it("条目层与目标不符、已停用或属于别的项目时拒绝；场景床不能关闭", () => {
    const db = makeDb();
    const { bed, music } = seedEntries(db);
    expect(
      setProjectSoundChoice(db, context(), {
        targetKind: "scene_bed",
        targetKey: "s",
        category: "c",
        entryId: music,
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
    expect(
      setProjectSoundChoice(db, context(), {
        targetKind: "scene_bed",
        targetKey: "s",
        category: "c",
        entryId: null,
      }),
    ).toMatchObject({ ok: false, code: "invalid_input" });
    expect(
      setProjectSoundChoice(db, context("prj_2"), {
        targetKind: "scene_bed",
        targetKey: "s",
        category: "c",
        entryId: bed,
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
    retireSoundEntry(db, context(), bed);
    expect(
      setProjectSoundChoice(db, context(), {
        targetKind: "scene_bed",
        targetKey: "s",
        category: "c",
        entryId: bed,
      }),
    ).toMatchObject({ ok: false, code: "invalid_relation" });
  });
});
