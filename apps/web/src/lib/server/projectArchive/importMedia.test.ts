/**
 * 项目包媒体登记（D-1112 第 3 步）：包内字节流式落盘 + 签名核验 + 版本登记去重；克隆只登记既有文件。
 * 真实 SQLite（内存库）、真实压缩包字节、Data Root 在 R: 的临时目录。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ProjectArchiveManifest } from "./manifest";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E06-088b";
mkdirSync(tempBase, { recursive: true });
const dataDir = mkdtempSync(join(tempBase, "import-media-"));
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;

const { createDb, mediaAssetVersions, runMigrations, users } = await import("@muvka/db");
const { createZipStream } = await import("../zipArchive");
const { openZipArchive } = await import("../zipArchiveReader");
const { registerArchiveMedia, registerCloneMedia } = await import("./importMedia");
const { ProjectImportError } = await import("./importErrors");

const db = createDb(":memory:");
const OWNER = "usr_target";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("png-body"),
]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypmp42"),
  Buffer.from("-x"),
]);

const LIMITS = {
  maxEntries: 100,
  maxTotalUncompressedBytes: 1024 * 1024,
  maxEntryUncompressedBytes: 1024 * 1024,
  maxCompressionRatio: 50,
};

async function zipOf(files: Record<string, Buffer>) {
  const entries = Object.entries(files).map(([name, bytes]) => ({
    name,
    size: bytes.byteLength,
    source: { kind: "bytes" as const, bytes },
  }));
  const chunks: Buffer[] = [];
  const reader = createZipStream(entries).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return openZipArchive({ kind: "bytes", bytes: Buffer.concat(chunks) }, LIMITS);
}

function manifestOf(media: ProjectArchiveManifest["media"]): ProjectArchiveManifest {
  return {
    format: "muvka-project-archive",
    formatVersion: 1,
    schema: { journalIdx: 0, journalTag: "t" },
    appVersion: "test",
    exportedAt: 1,
    project: { name: "p", sourceProjectId: "prj_src" },
    tableCounts: {},
    media,
    scopeMembers: [],
    chunks: [],
    activeSessionId: null,
    missingMedia: [],
  };
}

function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function filesIn(category: string): string[] {
  const dir = join(dataDir, "storage", category);
  return existsSync(dir) ? readdirSync(dir) : [];
}

beforeAll(() => {
  runMigrations(db);
  db.insert(users).values({ id: OWNER, name: "owner", passwordHash: "hash", createdAt: 1 }).run();
});

beforeEach(() => {
  rmSync(join(dataDir, "storage"), { recursive: true, force: true });
  db.delete(mediaAssetVersions).run();
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const imageEntry = (extra: Partial<ProjectArchiveManifest["media"][number]> = {}) => ({
  entry: "media/0-a.png",
  byteLength: PNG.byteLength,
  mediaKind: "image" as const,
  mediaType: "image/png",
  refs: ["storage/images/old-a.png", "storage/images/old-a-alias.png"],
  versionIds: ["mdv_old_1", "mdv_old_2"],
  meta: { width: 4, height: 3 },
  ...extra,
});

describe("registerArchiveMedia", () => {
  it("包内媒体流式落盘后 sha256 与源一致，同一份字节的多个引用与版本全部进映射", async () => {
    const reader = await zipOf({ "media/0-a.png": PNG });
    const result = await registerArchiveMedia(db, reader, manifestOf([imageEntry()]), {
      ownerUserId: OWNER,
    });
    expect(result.registered).toBe(1);
    expect(result.reused).toBe(0);
    const newRef = result.refMap.get("storage/images/old-a.png");
    expect(newRef).toMatch(/^storage\/images\/obj_.*\.png$/);
    expect(result.refMap.get("storage/images/old-a-alias.png")).toBe(newRef);
    const versionId = result.versionMap.get("mdv_old_1");
    expect(result.versionMap.get("mdv_old_2")).toBe(versionId);
    const rows = db.select().from(mediaAssetVersions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: versionId,
      ownerUserId: OWNER,
      sha256: sha(PNG),
      byteLength: PNG.byteLength,
      mediaType: "image/png",
      mediaKind: "image",
      width: 4,
      height: 3,
      dataRef: newRef,
    });
    expect(filesIn("images")).toHaveLength(1);
    await reader.close();
  });

  it("相同字节二次登记复用同一版本且不留新文件", async () => {
    const first = await registerArchiveMedia(
      db,
      await zipOf({ "media/0-a.png": PNG }),
      manifestOf([imageEntry()]),
      { ownerUserId: OWNER },
    );
    const second = await registerArchiveMedia(
      db,
      await zipOf({ "media/0-a.png": PNG }),
      manifestOf([imageEntry()]),
      { ownerUserId: OWNER },
    );
    expect(second.reused).toBe(1);
    expect(second.registered).toBe(0);
    expect(second.versionMap.get("mdv_old_1")).toBe(first.versionMap.get("mdv_old_1"));
    expect(second.refMap.get("storage/images/old-a.png")).toBe(
      first.refMap.get("storage/images/old-a.png"),
    );
    expect(db.select().from(mediaAssetVersions).all()).toHaveLength(1);
    expect(filesIn("images")).toHaveLength(1);
  });

  it("按 mediaKind 选存储分类：视频落 videos", async () => {
    const result = await registerArchiveMedia(
      db,
      await zipOf({ "media/0-v.mp4": MP4 }),
      manifestOf([
        {
          entry: "media/0-v.mp4",
          byteLength: MP4.byteLength,
          mediaKind: "video",
          mediaType: "video/mp4",
          refs: ["storage/videos/old.mp4"],
          versionIds: [],
        },
      ]),
      { ownerUserId: OWNER },
    );
    expect(result.refMap.get("storage/videos/old.mp4")).toMatch(/^storage\/videos\/obj_.*\.mp4$/);
    expect(filesIn("videos")).toHaveLength(1);
  });

  it("文件头与清单声明的 mediaType 不符：抛 archive_media_corrupt 且不留文件与版本行", async () => {
    const reader = await zipOf({ "media/0-a.png": Buffer.from("this is not a png at all") });
    const error = await registerArchiveMedia(
      db,
      reader,
      manifestOf([imageEntry({ byteLength: 24 })]),
      { ownerUserId: OWNER },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectImportError);
    expect(error).toMatchObject({ code: "archive_media_corrupt", retry: { retry: false } });
    expect(filesIn("images")).toHaveLength(0);
    expect(db.select().from(mediaAssetVersions).all()).toHaveLength(0);
  });

  it("签名一致但实际字节数与清单不符：同样按损坏处理", async () => {
    const reader = await zipOf({ "media/0-a.png": PNG });
    await expect(
      registerArchiveMedia(
        db,
        reader,
        manifestOf([imageEntry({ byteLength: PNG.byteLength + 1 })]),
        {
          ownerUserId: OWNER,
        },
      ),
    ).rejects.toMatchObject({ code: "archive_media_corrupt" });
    expect(filesIn("images")).toHaveLength(0);
  });

  it("调用方已中止：抛出且不留文件", async () => {
    const controller = new AbortController();
    controller.abort();
    const reader = await zipOf({ "media/0-a.png": PNG });
    await expect(
      registerArchiveMedia(db, reader, manifestOf([imageEntry()]), {
        ownerUserId: OWNER,
        signal: controller.signal,
      }),
    ).rejects.toBeTruthy();
    expect(filesIn("images")).toHaveLength(0);
  });
});

describe("registerCloneMedia", () => {
  function seedExisting(ref: string, bytes: Buffer): void {
    const full = join(dataDir, ...ref.split("/"));
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, bytes);
  }

  it("不新增文件：对既有文件算哈希后以既有 data ref 登记版本，多个引用都进映射", async () => {
    seedExisting("storage/images/src-a.png", PNG);
    const before = filesIn("images");
    const result = await registerCloneMedia(
      db,
      manifestOf([imageEntry({ refs: ["storage/images/src-a.png"], versionIds: ["mdv_old_1"] })]),
      { ownerUserId: OWNER, sourceProjectId: "prj_src" },
    );
    expect(filesIn("images")).toEqual(before);
    expect(result.refMap.get("storage/images/src-a.png")).toBe("storage/images/src-a.png");
    const rows = db.select().from(mediaAssetVersions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      dataRef: "storage/images/src-a.png",
      sha256: sha(PNG),
      ownerUserId: OWNER,
    });
    expect(result.versionMap.get("mdv_old_1")).toBe(rows[0]?.id);
    expect(result.registered).toBe(1);
  });

  it("同 owner 已有该 dataRef 的版本行时直接复用，不再新增行", async () => {
    seedExisting("storage/images/src-a.png", PNG);
    const first = await registerCloneMedia(
      db,
      manifestOf([imageEntry({ refs: ["storage/images/src-a.png"], versionIds: ["mdv_old_1"] })]),
      { ownerUserId: OWNER, sourceProjectId: "prj_src" },
    );
    const second = await registerCloneMedia(
      db,
      manifestOf([imageEntry({ refs: ["storage/images/src-a.png"], versionIds: ["mdv_old_1"] })]),
      { ownerUserId: OWNER, sourceProjectId: "prj_src" },
    );
    expect(second.reused).toBe(1);
    expect(second.registered).toBe(0);
    expect(second.versionMap.get("mdv_old_1")).toBe(first.versionMap.get("mdv_old_1"));
    expect(db.select().from(mediaAssetVersions).all()).toHaveLength(1);
  });

  it("既有文件已不存在的引用不进映射并列入 missing", async () => {
    const result = await registerCloneMedia(
      db,
      manifestOf([imageEntry({ refs: ["storage/images/gone.png"], versionIds: ["mdv_old_1"] })]),
      { ownerUserId: OWNER, sourceProjectId: "prj_src" },
    );
    expect(result.refMap.size).toBe(0);
    expect(result.versionMap.size).toBe(0);
    expect(result.missing).toEqual(["storage/images/gone.png"]);
  });
});
