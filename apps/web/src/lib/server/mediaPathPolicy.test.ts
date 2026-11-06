import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  assets,
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  mediaCandidates,
  projects,
  referenceBreakdownShots,
  referenceBreakdowns,
  runMigrations,
  users,
} from "@muvka/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isProjectMediaRef, parseSingleByteRangeHeader } from "./mediaPathPolicy";

const mocks = vi.hoisted(() => ({ requireProject: vi.fn(), serverContext: vi.fn() }));
vi.mock("@/lib/server/guard", () => ({ requireProject: mocks.requireProject }));
vi.mock("@/lib/server/context", () => ({ serverContext: mocks.serverContext }));
import { GET } from "../../app/api/projects/[projectId]/media/route";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mal-media-authority-")));
const previousDataDir = process.env.MUVKA_DATA_DIR;
const foreignRef = "storage/images/private.png";
const ownRef = "storage/images/own.png";
const legacyRef = "storage/images/legacy.png";
let db: ReturnType<typeof createDb>;

function read(ref: string, headers: HeadersInit = {}) {
  return GET(
    new Request(`http://localhost/api/projects/prj_a/media?path=${encodeURIComponent(ref)}`, {
      headers,
    }),
    { params: Promise.resolve({ projectId: "prj_a" }) },
  );
}

describe("旧媒体入口的真实授权", () => {
  beforeEach(() => {
    db?.$client.close();
    process.env.MUVKA_DATA_DIR = scratch;
    db = createDb(":memory:");
    runMigrations(db, join(__dirname, "..", "..", "..", "..", "..", "packages", "db", "drizzle"));
    for (const id of ["usr_a", "usr_b"])
      db.insert(users).values({ id, name: id, passwordHash: "hash", createdAt: 1 }).run();
    for (const [id, userId] of [
      ["prj_a", "usr_a"],
      ["prj_b", "usr_b"],
    ] as const)
      db.insert(projects).values({ id, userId, name: id, createdAt: 1, updatedAt: 1 }).run();
    db.insert(creationScopes)
      .values({
        id: "scope_a",
        ownerUserId: "usr_a",
        projectId: "prj_a",
        kind: "project",
        createdAt: 1,
      })
      .run();
    for (const [id, ownerUserId, dataRef] of [
      ["version_a", "usr_a", ownRef],
      ["version_b", "usr_b", foreignRef],
    ] as const) {
      db.insert(mediaAssetVersions)
        .values({
          id,
          ownerUserId,
          dataRef,
          sha256: id,
          byteLength: 12,
          mediaKind: "image",
          mediaType: "image/png",
          createdAt: 1,
        })
        .run();
    }
    for (const [ref, contents] of [
      [foreignRef, "private-byte"],
      [ownRef, "own-byte"],
      [legacyRef, "legacy-byte"],
      ["storage/images/orphan.png", "orphan"],
      ["projects/prj_a/uploads/input.png", "upload-byte"],
      ["projects/prj_b/uploads/input.png", "other-upload"],
    ] as const) {
      const full = join(scratch, ref);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, contents);
    }
    mocks.requireProject.mockResolvedValue({ id: "prj_a", userId: "usr_a" });
    mocks.serverContext.mockReturnValue({ db });
  });

  afterAll(() => {
    db?.$client.close();
    if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
    else process.env.MUVKA_DATA_DIR = previousDataDir;
    rmSync(scratch, { recursive: true, force: true });
  });

  // 复盘：docs/fixlog/2026-09-30-audit-auth-media-access.md
  it("regression: 已知外部私有版本路径不能读取字节或命中缓存（2026-09-30）", async () => {
    for (const headers of [
      new Headers(),
      new Headers({ range: "bytes=0-3" }),
      new Headers({ "if-none-match": '"12-1"' }),
    ]) {
      const response = await read(foreignRef, headers);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("private-byte");
      expect(response.headers.get("etag")).toBeNull();
    }
  });

  it("regression: 原有项目路径字段不能覆盖私有版本的权威归属（2026-09-30）", async () => {
    db.insert(assets)
      .values({
        id: "spoof",
        projectId: "prj_a",
        type: "character",
        name: "伪引用",
        generatedImagePath: foreignRef,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    expect((await read(foreignRef)).status).toBe(403);
  });

  it("regression: 没有真实项目引用的旧 storage 与上传不能全量读取（2026-09-30）", async () => {
    for (const ref of [
      "storage/images/orphan.png",
      "projects/prj_a/uploads/input.png",
      "projects/prj_b/uploads/input.png",
    ])
      expect((await read(ref)).status).toBe(403);
  });

  it("自有版本和项目有效持有版本可读取，移除持有后拒绝", async () => {
    expect(await (await read(ownRef)).text()).toBe("own-byte");
    db.insert(mediaAssetMemberships)
      .values({
        id: "membership",
        scopeId: "scope_a",
        mediaVersionId: "version_b",
        sourceKind: "archive",
        sourceId: "source",
        createdAt: 1,
      })
      .run();
    expect(await (await read(foreignRef)).text()).toBe("private-byte");
    db.update(mediaAssetMemberships)
      .set({ state: "removed", removedAt: 2 })
      .where(eq(mediaAssetMemberships.id, "membership"))
      .run();
    expect((await read(foreignRef)).status).toBe(403);
  });

  it("项目真实历史引用兼容绝对路径，Range 和缓存行为保留", async () => {
    db.insert(assets)
      .values({
        id: "legacy",
        projectId: "prj_a",
        type: "character",
        name: "历史",
        generatedImagePath: join(scratch, legacyRef),
        referenceImagePath: "projects/prj_a/uploads/input.png",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const full = await read(legacyRef);
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("legacy-byte");
    const range = await read(legacyRef, { range: "bytes=0-5" });
    expect(range.status).toBe(206);
    expect(await range.text()).toBe("legacy");
    expect((await read(legacyRef, { "if-none-match": full.headers.get("etag")! })).status).toBe(
      304,
    );
    expect(await (await read("projects/prj_a/uploads/input.png")).text()).toBe("upload-byte");
  });

  it("交付成片旁的外挂字幕与署名可读，别的同目录文件与别项目的不可读", async () => {
    const files: Array<[string, string]> = [
      ["storage/final/ep.mp4", "video"],
      ["storage/final/ep.srt", "srt"],
      ["storage/final/ep.sound-credits.txt", "credits"],
      ["storage/final/ep.exe", "bin"],
      ["storage/final/other.srt", "other"],
    ];
    for (const [ref, contents] of files) {
      mkdirSync(dirname(join(scratch, ref)), { recursive: true });
      writeFileSync(join(scratch, ref), contents);
    }
    db.insert(mediaCandidates)
      .values({
        id: "out_a",
        projectId: "prj_a",
        targetKind: "delivery_timeline",
        targetId: "tl",
        mediaKind: "video_composite",
        filePath: "storage/final/ep.mp4",
        state: "succeeded",
        createdAt: 1,
      })
      .run();
    expect(await (await read("storage/final/ep.mp4")).text()).toBe("video");
    expect(await (await read("storage/final/ep.srt")).text()).toBe("srt");
    expect(await (await read("storage/final/ep.sound-credits.txt")).text()).toBe("credits");
    expect((await read("storage/final/ep.exe")).status).toBe(403);
    expect((await read("storage/final/other.srt")).status).toBe(403);
  });

  it("本项目拉片镜头代表帧可读，同目录未登记文件与别项目的拉片代表帧不可读", async () => {
    const files: Array<[string, string]> = [
      ["storage/intermediate/breakdowns/rbd_a/shot-0.jpg", "frame-a"],
      ["storage/intermediate/breakdowns/rbd_a/work/half.jpg", "half"],
      ["storage/intermediate/breakdowns/rbd_b/shot-0.jpg", "frame-b"],
    ];
    for (const [ref, contents] of files) {
      mkdirSync(dirname(join(scratch, ref)), { recursive: true });
      writeFileSync(join(scratch, ref), contents);
    }
    for (const [id, projectId, versionId] of [
      ["rbd_a", "prj_a", "version_a"],
      ["rbd_b", "prj_b", "version_b"],
    ] as const) {
      db.insert(referenceBreakdowns)
        .values({
          id,
          projectId,
          sourceMediaVersionId: versionId,
          params: {},
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
      db.insert(referenceBreakdownShots)
        .values({
          id: `rbs_${id}`,
          breakdownId: id,
          projectId,
          ord: 0,
          startMs: 0,
          endMs: 1000,
          keyframeRef: `storage/intermediate/breakdowns/${id}/shot-0.jpg`,
          createdAt: 1,
          updatedAt: 1,
        })
        .run();
    }
    expect(await (await read("storage/intermediate/breakdowns/rbd_a/shot-0.jpg")).text()).toBe(
      "frame-a",
    );
    expect((await read("storage/intermediate/breakdowns/rbd_a/work/half.jpg")).status).toBe(403);
    expect((await read("storage/intermediate/breakdowns/rbd_b/shot-0.jpg")).status).toBe(403);
  });

  it("regression: 老绝对版本路径也阻止外部账号读取（2026-09-30）", async () => {
    db.update(mediaAssetVersions)
      .set({ dataRef: join(scratch, foreignRef) })
      .where(eq(mediaAssetVersions.id, "version_b"))
      .run();
    expect((await read(foreignRef)).status).toBe(403);
  });

  it("拒绝未授权及已删除项目，非媒体文件仍不可读", async () => {
    mocks.requireProject.mockResolvedValueOnce(null);
    expect((await read(ownRef)).status).toBe(404);
    db.update(projects).set({ deletedAt: 2 }).where(eq(projects.id, "prj_a")).run();
    expect((await read(ownRef)).status).toBe(403);
    writeFileSync(join(scratch, "muvka.sqlite"), "database");
    expect((await read("muvka.sqlite")).status).toBe(403);
  });
});

describe("project media path policy", () => {
  it("allows shared storage and only the current project's uploads", () => {
    expect(isProjectMediaRef("storage/images/render.png", "project-a")).toBe(true);
    expect(isProjectMediaRef("projects/project-a/uploads/input.png", "project-a")).toBe(true);
    expect(isProjectMediaRef("projects/project-b/uploads/input.png", "project-a")).toBe(false);
    expect(isProjectMediaRef("muvka.sqlite", "project-a")).toBe(false);
    expect(isProjectMediaRef("projects/project-a/notes.txt", "project-a")).toBe(false);
  });
});

describe("single byte range parser", () => {
  it("supports normal, open-ended, and suffix ranges", () => {
    expect(parseSingleByteRangeHeader("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseSingleByteRangeHeader("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseSingleByteRangeHeader("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseSingleByteRangeHeader("bytes=-200", 100)).toEqual({ start: 0, end: 99 });
  });

  it("rejects malformed, multiple, zero, reversed, and unsatisfiable ranges", () => {
    for (const value of [
      "bytes=",
      "bytes=0-1,2-3",
      "bytes=-0",
      "bytes=20-10",
      "bytes=100-",
      "bytes=abc-def",
    ]) {
      expect(parseSingleByteRangeHeader(value, 100)).toBe("invalid");
    }
    expect(parseSingleByteRangeHeader(null, 100)).toBeNull();
  });
});
