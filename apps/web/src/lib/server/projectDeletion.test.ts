// 2026-09-30 回归：docs/fixlog/2026-09-30-audit-project-media-purge.md
// 与 docs/fixlog/2026-09-30-audit-project-purge-order.md。
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentSessions,
  assets,
  createDb,
  directorStyles,
  episodeCharacterBindings,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  runMigrations,
  scriptEpisodes,
  scriptWorkspaces,
  settings,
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
  const root = mkdtempSync(join(tmpdir(), "project-deletion-"));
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
