/**
 * 项目包导出契约（D-1109、D-1110）：计划里有什么、没有什么、以及「包内无密钥」。
 *
 * 真实 SQLite（内存库）+ 数据根下真实文件；切片库用 `openSerializedDb` 打开 `project.db` 字节核对行。
 * 夹具：prj_1 有两张图（一张存在、一张已删）、一个有版本行的视频（经项目作用域成员关系挂接）、一个会话
 * （带归档块与指向上传文件的附件引用）；另有 prj_2 的行与全局 provider / 用量行作对照，必须不出现在包里。
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "mal-export-archive-")));
const dataDir = join(scratch, "data");
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;

const {
  agentSessions,
  assets,
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  openSerializedDb,
  projects,
  providerConfigs,
  runMigrations,
  usageRecords,
  users,
} = await import("@muvka/db");
const db = createDb(":memory:");
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db }) }));

const { PROJECT_DATA_MAP } = await import("./registry");
const { ProjectArchiveManifestSchema } = await import("./manifest");
const { ProjectArchiveError, planProjectArchive } = await import("./exportArchive");
const { createZipStream } = await import("../zipArchive");
const { openZipArchive } = await import("../zipArchiveReader");

function write(ref: string, content: string): void {
  const full = join(dataDir, ...ref.split("/"));
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

beforeAll(() => {
  runMigrations(db);
  db.insert(users).values({ id: "usr_1", name: "owner", passwordHash: "hash", createdAt: 1 }).run();
  for (const id of ["prj_1", "prj_2"]) {
    db.insert(projects)
      .values({
        id,
        userId: "usr_1",
        name: id === "prj_1" ? "My: Drama/Project" : "Other",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  }
  write("storage/images/a.png", "png-bytes");
  write("storage/videos/v.mp4", "mp4-bytes");
  write("projects/prj_1/uploads/att.png", "attachment-bytes");
  write("projects/prj_1/chunks/c1.md", "### user\nhello\n");
  const asset = (id: string, projectId: string, path: string) =>
    db
      .insert(assets)
      .values({
        id,
        projectId,
        type: "character",
        name: id,
        generatedImagePath: path,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
  asset("ast_ok", "prj_1", "storage/images/a.png");
  asset("ast_gone", "prj_1", "storage/images/gone.png");
  asset("ast_other", "prj_2", "storage/images/other.png");

  db.insert(mediaAssetVersions)
    .values({
      id: "mav_1",
      ownerUserId: "usr_1",
      dataRef: "storage/videos/v.mp4",
      sha256: "0".repeat(64),
      byteLength: 9,
      mediaKind: "video",
      mediaType: "video/mp4",
      width: 640,
      height: 360,
      durationMs: 3000,
      createdAt: 1,
    })
    .run();
  db.insert(creationScopes)
    .values({
      id: "scp_1",
      kind: "project",
      ownerUserId: "usr_1",
      projectId: "prj_1",
      createdAt: 1,
    })
    .run();
  db.insert(mediaAssetMemberships)
    .values({
      id: "mam_1",
      scopeId: "scp_1",
      mediaVersionId: "mav_1",
      sourceKind: "archive",
      sourceId: "src_1",
      state: "active",
      createdAt: 1,
    })
    .run();
  db.insert(agentSessions)
    .values({
      id: "ses_1",
      projectId: "prj_1",
      systemPrompt: "",
      messages: [
        { role: "user", content: [{ type: "image", path: "projects/prj_1/uploads/att.png" }] },
      ],
      chunks: [{ path: "projects/prj_1/chunks/c1.md", topics: "t", createdAt: 1 }],
      model: "",
      title: "t",
      deletedAt: 0,
      lastMessageAt: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  // 对照：全局 provider 配置与用量记录，绝不能进包。
  db.insert(providerConfigs)
    .values({
      id: "pc_1",
      providerId: "p",
      userId: "usr_1",
      enabled: true,
      inputValues: { apiKey: "secret://k" },
    })
    .run();
  db.insert(usageRecords)
    .values({ id: "use_1", projectId: "prj_1", userId: "usr_1", createdAt: 1 } as never)
    .run();
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(scratch, { recursive: true, force: true });
});

describe("planProjectArchive", () => {
  it("puts the manifest first, then project.db, media and chunks", async () => {
    const plan = await planProjectArchive(db, "prj_1", { now: Date.UTC(2026, 10, 6, 12) });
    const names = plan.entries.map((entry) => entry.name);
    expect(names[0]).toBe("manifest.json");
    expect(names[1]).toBe("project.db");
    expect(names.filter((name) => name.startsWith("media/")).length).toBe(3);
    expect(names.filter((name) => name.startsWith("chunks/")).length).toBe(1);
    expect(plan.fileName).toBe("My- Drama-Project-20261106.muvka.zip");

    const manifestBytes = (plan.entries[0]?.source as { bytes: Uint8Array }).bytes;
    const manifest = ProjectArchiveManifestSchema.parse(
      JSON.parse(Buffer.from(manifestBytes).toString("utf8")),
    );
    expect(manifest.project).toEqual({ name: "My: Drama/Project", sourceProjectId: "prj_1" });
    expect(manifest.activeSessionId).toBe("ses_1");
    expect(manifest.missingMedia).toEqual(["storage/images/gone.png"]);
    expect(manifest.chunks).toEqual([
      { entry: manifest.chunks[0]?.entry, ref: "projects/prj_1/chunks/c1.md" },
    ]);
    const video = manifest.media.find((item) => item.mediaKind === "video");
    expect(video).toMatchObject({
      mediaType: "video/mp4",
      versionIds: ["mav_1"],
      meta: { width: 640, height: 360, durationMs: 3000 },
    });
    expect(manifest.scopeMembers).toEqual([
      { versionId: "mav_1", sourceKind: "archive", sourceId: "src_1" },
    ]);
    // 会话附件靠叶子字符串扫描登记。
    expect(
      manifest.media.some((item) => item.refs.includes("projects/prj_1/uploads/att.png")),
    ).toBe(true);
    expect(plan.preview).toMatchObject({
      media: { count: 3, missing: 1 },
      chunks: 1,
      overLimit: false,
    });
    expect(plan.preview.tables.assets).toBe(2);
  });

  it("slices only this project's rows and never global, ledger or credential tables", async () => {
    const plan = await planProjectArchive(db, "prj_1");
    const dbEntry = plan.entries[1]?.source as { bytes: Uint8Array };
    const slice = openSerializedDb(dbEntry.bytes);
    try {
      expect(
        slice
          .select()
          .from(assets)
          .all()
          .map((row) => row.id)
          .sort(),
      ).toEqual(["ast_gone", "ast_ok"]);
      expect(
        slice
          .select()
          .from(projects)
          .all()
          .map((row) => [row.id, row.userId]),
      ).toEqual([["prj_1", "archive"]]);
      expect(slice.select().from(users).all()).toEqual([]);
      expect(slice.select().from(providerConfigs).all()).toEqual([]);
      expect(slice.select().from(usageRecords).all()).toEqual([]);
      expect(
        slice
          .select()
          .from(agentSessions)
          .all()
          .map((row) => row.id),
      ).toEqual(["ses_1"]);
    } finally {
      slice.$client.close();
    }
  });

  it("no secrets in package: every entry is free of credential markers and global tables stay empty", async () => {
    const plan = await planProjectArchive(db, "prj_1");
    const zip = await collect(createZipStream(plan.entries));
    const reader = await openZipArchive(
      { kind: "bytes", bytes: zip },
      {
        maxEntries: 100,
        maxTotalUncompressedBytes: 1 << 24,
        maxEntryUncompressedBytes: 1 << 24,
        maxCompressionRatio: 50,
      },
    );
    try {
      expect(reader.entries().map((entry) => entry.name)).toEqual(
        plan.entries.map((entry) => entry.name),
      );
      for (const entry of reader.entries()) {
        const bytes = await reader.readEntry(entry.name);
        for (const marker of ["secret://", "provider-secrets", "apiKey"]) {
          expect(bytes.includes(marker), `${entry.name} contains ${marker}`).toBe(false);
        }
      }
    } finally {
      await reader.close();
    }
    // 全局 / 账本邻域表在数据地图里都不是 include 或 session_copy，所以切片里没有它们的行。
    for (const name of [
      "users",
      "providerConfigs",
      "usageRecords",
      "tasks",
      "approvalEvents",
      "settings",
    ]) {
      expect(["include", "session_copy"]).not.toContain(PROJECT_DATA_MAP[name]?.mode);
    }
  });

  it("refuses to export when project text carries a credential reference", async () => {
    db.insert(assets)
      .values({
        id: "ast_leak",
        projectId: "prj_2",
        type: "character",
        name: "leak",
        description: "token secret://abc",
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    await expect(planProjectArchive(db, "prj_2")).rejects.toMatchObject({
      code: "archive_secret_detected",
    });
  });

  it("reports totals and limits and rejects an unknown project", async () => {
    await expect(planProjectArchive(db, "prj_none")).rejects.toBeInstanceOf(ProjectArchiveError);
    const plan = await planProjectArchive(db, "prj_1");
    expect(plan.preview.limits.maxEntries).toBe(20_000);
    expect(plan.totalBytes).toBe(plan.entries.reduce((sum, entry) => sum + entry.size, 0));
  });
});
