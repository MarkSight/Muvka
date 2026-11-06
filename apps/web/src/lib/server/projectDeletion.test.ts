// 2026-09-30 回归：docs/fixlog/2026-09-30-audit-project-media-purge.md
// 与 docs/fixlog/2026-09-30-audit-project-purge-order.md。
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentQueuedInputs,
  agentSessions,
  assets,
  createDb,
  directorStyles,
  episodeCharacterBindings,
  mediaAssetVersions,
  mediaCandidateSources,
  mediaCandidates,
  projects,
  referenceBreakdownShots,
  referenceBreakdowns,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  settings,
  storyboardReferenceSuggestions,
  storyboards,
  tasks,
  users,
  videoCandidates,
  videoTracks,
} from "@muvka/db";
import { TaskCenter } from "@muvka/tasks";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importAsset } from "./dataObjects/assetCommands";
import {
  continuityGenerationAckKey,
  writeContinuityGenerationAck,
} from "./dataObjects/continuityGenerationAckCommands";
import {
  collectProjectMediaRefs,
  moveProjectToTrash,
  previewProjectDeletion,
  purgeProject,
  restoreProject,
} from "./projectDeletion";

const migrations = join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle");
const previousDataDir = process.env.MUVKA_DATA_DIR;

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
});

function makeDb() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-deletion-")));
  process.env.MUVKA_DATA_DIR = root;
  for (const dir of ["images", "videos", "audio"]) {
    mkdirSync(join(root, "storage", dir), { recursive: true });
  }
  const db = createDb(":memory:");
  runMigrations(db, migrations);
  db.insert(users)
    .values({ id: "usr_1", name: "User", passwordHash: "hash", locale: "en", createdAt: 1 })
    .run();
  db.insert(projects)
    .values({ id: "prj_1", userId: "usr_1", name: "Project", createdAt: 1, updatedAt: 1 })
    .run();
  return { db, root };
}

function writeDataFile(root: string, ref: string, content: string): string {
  const file = join(root, ...ref.split("/"));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}

function seedProject(db: ReturnType<typeof createDb>, root: string) {
  writeDataFile(root, "storage/images/shared.png", "image-bytes");
  writeDataFile(root, "storage/videos/clip.mp4", "video-bytes");
  writeDataFile(root, "storage/audio/line.wav", "audio-bytes");
  writeDataFile(root, "projects/prj_1/chunks/chunk-1.md", "chunk-bytes");

  db.insert(scriptWorkspaces)
    .values({ id: "sws_1", projectId: "prj_1", kind: "skeleton", updatedAt: 1 })
    .run();
  db.insert(assets)
    .values({
      id: "ast_1",
      projectId: "prj_1",
      type: "character",
      name: "Hero",
      referenceImagePath: "storage/images/shared.png",
      generatedImagePath: "storage/images/shared.png",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(storyboards)
    .values({
      id: "sb_1",
      projectId: "prj_1",
      order: 0,
      imagePath: "storage/images/shared.png",
      audioPath: "storage/audio/line.wav",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  db.insert(videoTracks)
    .values({ id: "trk_1", projectId: "prj_1", order: 0, createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(videoCandidates)
    .values({
      id: "vdc_1",
      projectId: "prj_1",
      trackId: "trk_1",
      filePath: "storage/videos/clip.mp4",
      state: "succeeded",
      createdAt: 1,
    })
    .run();
  db.insert(mediaCandidates)
    .values({
      id: "mcd_1",
      projectId: "prj_1",
      targetKind: "asset",
      targetId: "ast_1",
      mediaKind: "image",
      filePath: "storage/images/shared.png",
      state: "succeeded",
      createdAt: 1,
    })
    .run();
  db.insert(directorStyles)
    .values({
      id: "dst_1",
      projectId: "prj_1",
      name: "Project style",
      promptFragment: "style",
    })
    .run();
  db.insert(agentSessions)
    .values({
      id: "ses_1",
      projectId: "prj_1",
      systemPrompt: "",
      messages: [],
      chunks: [{ path: "projects/prj_1/chunks/chunk-1.md", topics: "old", createdAt: 1 }],
      model: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

describe("project deletion owner", () => {
  it("regression: purge 保留其他项目及私人版本持有的同一字节（2026-09-30-audit-purge）", () => {
    const { db, root } = makeDb();
    seedProject(db, root);
    db.insert(projects)
      .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
      .run();
    const source = db.select().from(assets).where(eq(assets.id, "ast_1")).get();
    if (!source) throw new Error("fixture source missing");
    const imported = importAsset(
      db,
      { projectId: "prj_2", actor: "user", source: "api", operationId: "op_import" },
      { ...source, referenceImagePath: join(root, "storage/images/shared.png") },
    );
    if (!imported.ok) throw new Error(imported.code);
    db.insert(mediaAssetVersions)
      .values({
        id: "ver_audio",
        ownerUserId: "usr_1",
        dataRef: "storage/audio/line.wav",
        sha256: "audio-sha",
        byteLength: 11,
        mediaKind: "audio",
        mediaType: "audio/wav",
        createdAt: 1,
      })
      .run();
    const result = purgeProject(db, new TaskCenter(db), "prj_1", ["image", "audio"]);
    expect(existsSync(join(root, "storage/images/shared.png"))).toBe(true);
    expect(existsSync(join(root, "storage/audio/line.wav"))).toBe(true);
    expect(result.releasedBytes).toBe("chunk-bytes".length);
    expect(
      db
        .select()
        .from(assets)
        .all()
        .map((row) => row.id),
    ).toEqual([imported.value.id]);
    expect(purgeProject(db, new TaskCenter(db), "prj_1", ["image"]).deletedFiles).toBe(0);
  });

  it("regression: 含连续性绑定的项目按子表到父表清除（2026-09-30-audit-purge）", () => {
    const { db, root } = makeDb();
    seedProject(db, root);
    db.insert(scriptEpisodes)
      .values({ id: "ep_1", projectId: "prj_1", createdAt: 1, updatedAt: 1 })
      .run();
    db.insert(episodeCharacterBindings)
      .values({
        id: "bind_1",
        projectId: "prj_1",
        scriptEpisodeId: "ep_1",
        characterAssetId: "ast_1",
        boundAssetId: "ast_1",
      })
      .run();
    expect(() => purgeProject(db, new TaskCenter(db), "prj_1", [])).not.toThrow();
    expect(db.select().from(episodeCharacterBindings).all()).toHaveLength(0);
    expect(db.select().from(scriptEpisodes).all()).toHaveLength(0);
  });

  it("regression: 数据库清理失败不取消仍保留项目的任务（2026-09-30-audit-purge）", () => {
    const { db, root } = makeDb();
    seedProject(db, root);
    const center = new TaskCenter(db);
    const task = center.create({ projectId: "prj_1", type: "export" });
    const cancel = vi.spyOn(center, "cancelAll");
    vi.spyOn(db, "transaction").mockImplementationOnce(() => {
      throw new Error("database_busy");
    });
    expect(() => purgeProject(db, center, "prj_1", ["image"])).toThrow("database_busy");
    expect(cancel).not.toHaveBeenCalled();
    expect(center.get(task.id)?.state).toBe("pending");
    expect(existsSync(join(root, "storage/images/shared.png"))).toBe(true);
  });

  it("previews unique media counts and moves a project to trash without deleting files", () => {
    const { db, root } = makeDb();
    seedProject(db, root);
    const center = new TaskCenter(db);
    const task = center.create({
      projectId: "prj_1",
      type: "asset_image_generation",
      relatedObject: { kind: "asset", id: "ast_1" },
    });

    const preview = previewProjectDeletion(db, "prj_1");
    expect(preview.media.image.count).toBe(1);
    expect(preview.media.video.count).toBe(1);
    expect(preview.media.audio.count).toBe(1);

    moveProjectToTrash(db, center, "prj_1", ["image", "audio"]);
    expect(
      db.select().from(projects).where(eq(projects.id, "prj_1")).get()?.deletedAt,
    ).toBeGreaterThan(0);
    expect(center.get(task.id)?.state).toBe("cancelled");
    expect(existsSync(join(root, "storage", "images", "shared.png"))).toBe(true);

    restoreProject(db, "prj_1");
    expect(db.select().from(projects).where(eq(projects.id, "prj_1")).get()?.deletedAt).toBe(0);
  });

  it("purge 收尾删除 imports/<projectId>/ 暂存目录，不动其他项目的暂存", () => {
    const { db, root } = makeDb();
    seedProject(db, root);
    writeDataFile(root, "imports/prj_1/archive.zip", "staged");
    writeDataFile(root, "imports/prj_2/archive.zip", "other");

    const result = purgeProject(db, new TaskCenter(db), "prj_1", []);

    expect(existsSync(join(root, "imports", "prj_1"))).toBe(false);
    expect(existsSync(join(root, "imports", "prj_2", "archive.zip"))).toBe(true);
    expect(result.failedFiles).toEqual([]);
  });

  it("purges project rows and deletes only selected media plus conversation chunks", () => {
    const { db, root } = makeDb();
    seedProject(db, root);
    const center = new TaskCenter(db);

    const result = purgeProject(db, center, "prj_1", ["image"]);

    expect(result.releasedBytes).toBe("image-bytes".length + "chunk-bytes".length);
    expect(existsSync(join(root, "storage", "images", "shared.png"))).toBe(false);
    expect(existsSync(join(root, "storage", "videos", "clip.mp4"))).toBe(true);
    expect(existsSync(join(root, "storage", "audio", "line.wav"))).toBe(true);
    expect(db.select().from(projects).all()).toHaveLength(0);
    expect(db.select().from(assets).all()).toHaveLength(0);
    expect(db.select().from(directorStyles).all()).toHaveLength(0);
    expect(db.select().from(storyboards).all()).toHaveLength(0);
    expect(db.select().from(tasks).all()).toHaveLength(0);
  });
});

it("regression: 清除项目同时删除确认记忆且保留其他项目（2026-10-20）", () => {
  const { db, root } = makeDb();
  seedProject(db, root);
  const ack = { fingerprint: "a".repeat(64), actor: "usr_1", reason: "reviewed" };
  writeContinuityGenerationAck(db, continuityGenerationAckKey("prj_1", "asset", "asset"), ack);
  writeContinuityGenerationAck(db, continuityGenerationAckKey("prj_10", "asset", "asset"), ack);
  purgeProject(db, new TaskCenter(db), "prj_1", []);
  expect(
    db
      .select()
      .from(settings)
      .all()
      .map((row) => row.key),
  ).toEqual([continuityGenerationAckKey("prj_10", "asset", "asset")]);
});

it("清除项目同时清掉排队输入且保留其他项目的排队（D-1002）", () => {
  const { db, root } = makeDb();
  seedProject(db, root);
  db.insert(projects)
    .values({ id: "prj_2", userId: "usr_1", name: "Other", createdAt: 1, updatedAt: 1 })
    .run();
  db.insert(agentSessions)
    .values({
      id: "ses_2",
      projectId: "prj_2",
      systemPrompt: "",
      messages: [],
      chunks: [],
      model: "",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  const queued = (id: string, projectId: string, sessionId: string) => ({
    id,
    projectId,
    sessionId,
    seq: 1,
    text: "排队原话",
    actorId: "usr_1",
    createdAt: 1,
  });
  db.insert(agentQueuedInputs)
    .values([queued("aqi_1", "prj_1", "ses_1"), queued("aqi_2", "prj_2", "ses_2")])
    .run();
  purgeProject(db, new TaskCenter(db), "prj_1", []);
  expect(
    db
      .select()
      .from(agentQueuedInputs)
      .all()
      .map((row) => row.id),
  ).toEqual(["aqi_2"]);
});

describe("D-701 血缘来源与项目清除", () => {
  function seedDerived(db: ReturnType<typeof createDb>, root: string) {
    seedProject(db, root);
    writeDataFile(root, "storage/images/child.png", "child-bytes");
    writeDataFile(root, "storage/images/mask-1.png", "mask-bytes");
    writeDataFile(root, "storage/images/markup-1.png", "markup-bytes");
    db.insert(mediaCandidates)
      .values({
        id: "mcd_child",
        projectId: "prj_1",
        targetKind: "asset",
        targetId: "ast_1",
        mediaKind: "image",
        filePath: "storage/images/child.png",
        state: "succeeded",
        derivationKind: "inpaint",
        derivationKey: "refine:task_1",
        createdAt: 2,
      })
      .run();
    db.insert(mediaCandidateSources)
      .values([
        {
          candidateId: "mcd_child",
          ordinal: 0,
          projectId: "prj_1",
          role: "base",
          sourceCandidateId: "mcd_1",
          sourceRef: "storage/images/shared.png",
        },
        {
          candidateId: "mcd_child",
          ordinal: 1,
          projectId: "prj_1",
          role: "mask",
          sourceCandidateId: null,
          sourceRef: "storage/images/mask-1.png",
        },
        {
          candidateId: "mcd_child",
          ordinal: 2,
          projectId: "prj_1",
          role: "markup",
          sourceCandidateId: null,
          sourceRef: "storage/images/markup-1.png",
        },
      ])
      .run();
  }

  it("收集 mask / markup 的 source_ref 为图片引用", () => {
    const { db, root } = makeDb();
    seedDerived(db, root);
    const paths = collectProjectMediaRefs(db, "prj_1").map((ref) => `${ref.kind}:${ref.path}`);
    expect(paths).toContain("image:storage/images/mask-1.png");
    expect(paths).toContain("image:storage/images/markup-1.png");
  });

  it("purge 删除蒙版与标记字节并清空来源行", () => {
    const { db, root } = makeDb();
    seedDerived(db, root);
    purgeProject(db, new TaskCenter(db), "prj_1", ["image"]);
    expect(existsSync(join(root, "storage", "images", "mask-1.png"))).toBe(false);
    expect(existsSync(join(root, "storage", "images", "markup-1.png"))).toBe(false);
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(0);
  });

  it("删子候选级联删来源行；删父候选不影响子候选的来源行", () => {
    const { db, root } = makeDb();
    seedDerived(db, root);
    db.delete(mediaCandidates).where(eq(mediaCandidates.id, "mcd_1")).run();
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(3);
    db.delete(mediaCandidates).where(eq(mediaCandidates.id, "mcd_child")).run();
    expect(db.select().from(mediaCandidateSources).all()).toHaveLength(0);
  });
});

describe("D-801 拉片与项目清除", () => {
  function seedBreakdown(db: ReturnType<typeof createDb>, root: string) {
    seedProject(db, root);
    writeDataFile(root, "storage/intermediate/breakdowns/rbd_1/shot-0.jpg", "frame-bytes");
    db.insert(mediaAssetVersions)
      .values({
        id: "ver_ref",
        ownerUserId: "usr_1",
        dataRef: "storage/videos/clip.mp4",
        sha256: "ref",
        byteLength: 1,
        mediaKind: "video",
        mediaType: "video/mp4",
        createdAt: 1,
      })
      .run();
    db.insert(referenceBreakdowns)
      .values({
        id: "rbd_1",
        projectId: "prj_1",
        sourceMediaVersionId: "ver_ref",
        params: {},
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(referenceBreakdownShots)
      .values({
        id: "rbs_1",
        breakdownId: "rbd_1",
        projectId: "prj_1",
        ord: 0,
        startMs: 0,
        endMs: 1000,
        keyframeRef: "storage/intermediate/breakdowns/rbd_1/shot-0.jpg",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    db.insert(storyboardReferenceSuggestions)
      .values({
        id: "rsg_1",
        projectId: "prj_1",
        storyboardId: "sb_1",
        breakdownId: "rbd_1",
        shotId: "rbs_1",
        suggested: { durationSec: 1 },
        baseline: { durationSec: 3 },
        fieldStates: { durationSec: "pending" },
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }

  it("收集每镜代表帧为图片引用", () => {
    const { db, root } = makeDb();
    seedBreakdown(db, root);
    const paths = collectProjectMediaRefs(db, "prj_1").map((ref) => `${ref.kind}:${ref.path}`);
    expect(paths).toContain("image:storage/intermediate/breakdowns/rbd_1/shot-0.jpg");
  });

  it("purge 删除拉片三表行，并按图片范围删除代表帧", () => {
    const { db, root } = makeDb();
    seedBreakdown(db, root);
    purgeProject(db, new TaskCenter(db), "prj_1", ["image"]);
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
    expect(db.select().from(referenceBreakdownShots).all()).toHaveLength(0);
    expect(db.select().from(storyboardReferenceSuggestions).all()).toHaveLength(0);
    expect(
      existsSync(join(root, "storage", "intermediate", "breakdowns", "rbd_1", "shot-0.jpg")),
    ).toBe(false);
    expect(existsSync(join(root, "storage", "videos", "clip.mp4"))).toBe(true);
  });

  it("不选图片范围时代表帧字节保留，行仍被清除", () => {
    const { db, root } = makeDb();
    seedBreakdown(db, root);
    purgeProject(db, new TaskCenter(db), "prj_1", []);
    expect(db.select().from(referenceBreakdowns).all()).toHaveLength(0);
    expect(
      existsSync(join(root, "storage", "intermediate", "breakdowns", "rbd_1", "shot-0.jpg")),
    ).toBe(true);
  });
});

describe("D-1108 media ref columns derive from the data map", () => {
  function seedSheet(db: ReturnType<typeof createDb>, root: string) {
    seedProject(db, root);
    writeDataFile(root, "storage/images/sheet.png", "sheet-bytes");
    db.update(assets)
      .set({ sheetKind: "character_sheet", sheetConfirmedImagePath: "storage/images/sheet.png" })
      .where(eq(assets.id, "ast_1"))
      .run();
  }

  it("collects assets.sheetConfirmedImagePath (missed before)", () => {
    const { db, root } = makeDb();
    seedSheet(db, root);
    const paths = collectProjectMediaRefs(db, "prj_1").map((ref) => `${ref.kind}:${ref.path}`);
    expect(paths).toContain("image:storage/images/sheet.png");
  });

  it("before/after deletion list: only the confirmed sheet is added, order unchanged", () => {
    const { db, root } = makeDb();
    seedSheet(db, root);
    const paths = collectProjectMediaRefs(db, "prj_1").map((ref) => `${ref.kind}:${ref.path}`);
    expect(paths).toEqual([
      "image:storage/images/shared.png",
      "image:storage/images/sheet.png",
      "audio:storage/audio/line.wav",
      "video:storage/videos/clip.mp4",
    ]);
  });

  it("purge deletes the confirmed sheet bytes", () => {
    const { db, root } = makeDb();
    seedSheet(db, root);
    purgeProject(db, new TaskCenter(db), "prj_1", ["image"]);
    expect(existsSync(join(root, "storage", "images", "sheet.png"))).toBe(false);
  });
});
