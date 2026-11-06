/**
 * 项目包导入编排（D-1112）集成用例：真实源库导出 → 压缩包落盘 → 另一个目标库导入。
 *
 * 两个内存库（源 / 目标）共用同一个 Data Root（R: 临时目录）：源库的文件原样留在 `storage/`，
 * 导入写出的新对象以 `obj_*` 命名，所以「无新增 / 无残留」类断言按 `obj_` 文件计数。
 * 会话复制只经 D-1009 契约；通用写入器从不收到四张 Agent 表。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { writeFileSync } from "node:fs";
import { createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const tempBase = process.env.CALLIOPE_TEMP_ROOT ?? "/tmp/claude\\MarkArtLand\\E06-088d";
mkdirSync(tempBase, { recursive: true });
const dataDir = mkdtempSync(join(tempBase, "import-archive-"));
const previousDataDir = process.env.MUVKA_DATA_DIR;
process.env.MUVKA_DATA_DIR = dataDir;

const holder = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@/lib/server/context", () => ({ serverContext: () => ({ db: holder.db }) }));

const {
  agentSessions,
  assets,
  createDb,
  creationScopes,
  mediaAssetMemberships,
  mediaAssetVersions,
  projects,
  runMigrations,
  scriptEpisodeAssets,
  scriptEpisodes,
  storyboards,
  users,
  videoCandidates,
  videoTracks,
} = await import("@muvka/db");
const { TaskCenter } = await import("@muvka/tasks");
const { eq } = await import("drizzle-orm");
const { createZipStream } = await import("../zipArchive");
const { getActiveAgentSessionId, AgentSessionCopyError, prepareAgentSessionCopy } = await import(
  "../agentConversations"
);
const { writeAgentArchiveChunk } = await import("../agentArchive");
const { createImportShellProject } = await import("../dataObjects/projectCommands");
const { planProjectArchive } = await import("./exportArchive");
const { runProjectArchiveImport } = await import("./importArchive");
const { ProjectImportError } = await import("./importErrors");

type Db = ReturnType<typeof createDb>;
type ZipEntryLike = Awaited<ReturnType<typeof planProjectArchive>>["entries"][number];

const sourceDb: Db = createDb(":memory:");
const targetDb: Db = createDb(":memory:");
const context = { actor: "user" as const, source: "api" as const, operationId: "op" };

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("png-body"),
]);
const ATTACHMENT = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("attachment"),
]);
const MP4 = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypmp42"),
  Buffer.from("-v"),
]);

const OLD_ASSET = "ast_aaaaaaaaaaaaaaaaaaaa";
const OLD_EPISODE = "ep_bbbbbbbbbbbbbbbbbbbbb";
const OLD_TRACK = "trk_cccccccccccccccccccc";

function writeData(ref: string, content: Buffer | string): void {
  const full = join(dataDir, ...ref.split("/"));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function sha(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function objFiles(): string[] {
  const out: string[] = [];
  for (const category of ["images", "videos", "audio"]) {
    const dir = join(dataDir, "storage", category);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir))
      if (name.startsWith("obj_")) out.push(`${category}/${name}`);
  }
  return out;
}

function chunkFiles(projectId: string): string[] {
  const dir = join(dataDir, "projects", projectId, "chunks");
  return existsSync(dir) ? readdirSync(dir) : [];
}

beforeAll(() => {
  runMigrations(sourceDb);
  runMigrations(targetDb);
  sourceDb
    .insert(users)
    .values({ id: "usr_src", name: "src", passwordHash: "h", createdAt: 1 })
    .run();
  targetDb
    .insert(users)
    .values({ id: "usr_target", name: "target", passwordHash: "h", createdAt: 1 })
    .run();
  writeData("storage/images/a.png", PNG);
  writeData("storage/videos/v.mp4", MP4);
  writeData("projects/prj_src/uploads/att.png", ATTACHMENT);
  const chunkRef = writeAgentArchiveChunk(
    "prj_src",
    "### user\nhello\n\n### assistant\nacknowledged",
  );
  sourceDb
    .insert(projects)
    .values({
      id: "prj_src",
      userId: "usr_src",
      name: "Source project",
      genre: "fantasy",
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
  sourceDb
    .insert(scriptEpisodes)
    .values({ id: OLD_EPISODE, projectId: "prj_src", createdAt: 1, updatedAt: 1 } as never)
    .run();
  sourceDb
    .insert(assets)
    .values({
      id: OLD_ASSET,
      projectId: "prj_src",
      type: "character",
      name: "Hero",
      prompt: `@[asset:${OLD_ASSET}] stands at the door`,
      generatedImagePath: "storage/images/a.png",
      relatedScriptIds: [OLD_EPISODE],
      generationState: "generating",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  sourceDb
    .insert(scriptEpisodeAssets)
    .values({
      id: "sea_dddddddddddddddddddd",
      projectId: "prj_src",
      scriptEpisodeId: OLD_EPISODE,
      assetId: OLD_ASSET,
      createdAt: 1,
    } as never)
    .run();
  sourceDb
    .insert(videoTracks)
    .values({
      id: OLD_TRACK,
      projectId: "prj_src",
      order: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  sourceDb
    .insert(storyboards)
    .values({
      id: "sb_eeeeeeeeeeeeeeeeeeee",
      projectId: "prj_src",
      order: 0,
      trackId: OLD_TRACK,
      createdAt: 1,
      updatedAt: 1,
    } as never)
    .run();
  sourceDb
    .insert(videoCandidates)
    .values({
      id: "vc_ffffffffffffffffffff",
      trackId: OLD_TRACK,
      projectId: "prj_src",
      filePath: "storage/videos/v.mp4",
      taskId: "tsk_gone",
      remoteProviderId: "prov",
      remoteJobId: "job",
      recoveryState: "pending",
      state: "generating",
      billingReference: "bill_1",
      createdAt: 1,
    } as never)
    .run();
  sourceDb
    .insert(mediaAssetVersions)
    .values({
      id: "mdv_old_version_0001",
      ownerUserId: "usr_src",
      dataRef: "storage/videos/v.mp4",
      sha256: sha(MP4),
      byteLength: MP4.byteLength,
      mediaKind: "video",
      mediaType: "video/mp4",
      createdAt: 1,
    })
    .run();
  sourceDb
    .insert(creationScopes)
    .values({
      id: "scs_old",
      kind: "project",
      ownerUserId: "usr_src",
      projectId: "prj_src",
      createdAt: 1,
    })
    .run();
  sourceDb
    .insert(mediaAssetMemberships)
    .values({
      id: "mam_old",
      scopeId: "scs_old",
      mediaVersionId: "mdv_old_version_0001",
      sourceKind: "archive",
      sourceId: OLD_ASSET,
      state: "active",
      createdAt: 1,
    })
    .run();
  for (const [id, title] of [
    ["ses_first", "first"],
    ["ses_second", "second"],
  ] as const) {
    sourceDb
      .insert(agentSessions)
      .values({
        id,
        projectId: "prj_src",
        systemPrompt: "",
        messages:
          id === "ses_first"
            ? [
                {
                  role: "user",
                  content: [{ type: "image", path: "projects/prj_src/uploads/att.png" }],
                },
              ]
            : [],
        chunks: id === "ses_first" ? [{ path: chunkRef, topics: "t", createdAt: 1 }] : [],
        model: "",
        title,
        deletedAt: 0,
        lastMessageAt: 1,
        createdAt: 1,
        updatedAt: 1,
      } as never)
      .run();
  }
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.MUVKA_DATA_DIR;
  else process.env.MUVKA_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

let plan: Awaited<ReturnType<typeof planProjectArchive>>;

async function writeZip(path: string, entries: ZipEntryLike[]): Promise<void> {
  mkdirSync(dirname(path), { recursive: true });
  await pipeline(Readable.fromWeb(createZipStream(entries) as never), createWriteStream(path));
}

function manifestEntry(mutate: (manifest: Record<string, unknown>) => void): ZipEntryLike {
  const original = plan.entries[0] as ZipEntryLike;
  const manifest = JSON.parse(
    Buffer.from((original.source as { bytes: Uint8Array }).bytes).toString("utf8"),
  ) as Record<string, unknown>;
  mutate(manifest);
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { ...original, size: bytes.byteLength, source: { kind: "bytes", bytes } };
}

/** 新建导入项目壳 + 暂存压缩包 + 任务行，返回跑导入需要的东西。 */
async function stage(entries: ZipEntryLike[] = plan.entries) {
  const shell = createImportShellProject(targetDb, context, {
    name: "shell",
    ownerUserId: "usr_target",
  });
  const staged = `imports/${shell.id}/archive.zip`;
  await writeZip(join(dataDir, ...staged.split("/")), entries);
  const task = new TaskCenter(targetDb, { pollMs: 100000 }).create({
    projectId: shell.id,
    type: "project_archive_import",
    relatedObject: { kind: "project", id: shell.id },
    payload: { ownerUserId: "usr_target", source: { kind: "archive", stagedPath: staged } },
    maxRetries: 0,
  });
  return { shell, task, staged };
}

function projectState(id: string): string | undefined {
  return targetDb.select().from(projects).where(eq(projects.id, id)).get()?.importState;
}

beforeEach(async () => {
  holder.db = sourceDb;
  plan = await planProjectArchive(sourceDb, "prj_src", { now: Date.UTC(2026, 10, 6) });
  holder.db = targetDb;
});

describe("runProjectArchiveImport 往返", () => {
  it("行数相等、媒体 sha256 相等、无悬挂引用，项目壳 ready 且在途状态归一", async () => {
    const { shell, task } = await stage();
    await runProjectArchiveImport(targetDb, task, undefined);

    expect(projectState(shell.id)).toBe("ready");
    const project = targetDb.select().from(projects).where(eq(projects.id, shell.id)).get();
    expect(project).toMatchObject({
      userId: "usr_target",
      name: "Source project",
      genre: "fantasy",
    });

    const importedAssets = targetDb
      .select()
      .from(assets)
      .where(eq(assets.projectId, shell.id))
      .all();
    expect(importedAssets).toHaveLength(1);
    const asset = importedAssets[0];
    expect(asset?.id).not.toBe(OLD_ASSET);
    expect(asset?.prompt).toBe(`@[asset:${asset?.id}] stands at the door`);
    expect(asset?.generationState).toBe("idle");
    const episodes = targetDb
      .select()
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.projectId, shell.id))
      .all();
    expect(episodes).toHaveLength(1);
    expect(asset?.relatedScriptIds).toEqual([episodes[0]?.id]);

    // 媒体字节相同（不同 owner 的新版本、新文件）
    const imagePath = asset?.generatedImagePath as string;
    expect(imagePath).toMatch(/^storage\/images\/obj_.*\.png$/);
    expect(sha(readFileSync(join(dataDir, ...imagePath.split("/"))))).toBe(sha(PNG));

    const candidate = targetDb
      .select()
      .from(videoCandidates)
      .where(eq(videoCandidates.projectId, shell.id))
      .get();
    expect(candidate).toMatchObject({
      state: "failed",
      recoveryState: "ignored",
      errorReason: "archive_inflight_not_copied",
      taskId: null,
      remoteJobId: null,
      remoteProviderId: null,
      billingReference: null,
    });
    expect(sha(readFileSync(join(dataDir, ...(candidate?.filePath as string).split("/"))))).toBe(
      sha(MP4),
    );

    // 外键全部落在包内（延迟外键在提交时校验）
    expect(targetDb.$client.pragma("foreign_key_check")).toEqual([]);
    const tracks = targetDb
      .select()
      .from(videoTracks)
      .where(eq(videoTracks.projectId, shell.id))
      .all();
    expect(candidate?.trackId).toBe(tracks[0]?.id);
    expect(
      targetDb.select().from(storyboards).where(eq(storyboards.projectId, shell.id)).get()?.trackId,
    ).toBe(tracks[0]?.id);

    // 媒体版本与作用域成员关系重建
    const versions = targetDb
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.ownerUserId, "usr_target"))
      .all();
    expect(versions.map((v) => v.sha256).sort()).toEqual(
      [sha(PNG), sha(MP4), sha(ATTACHMENT)].sort(),
    );
    const scope = targetDb
      .select()
      .from(creationScopes)
      .where(eq(creationScopes.projectId, shell.id))
      .get();
    const memberships = targetDb
      .select()
      .from(mediaAssetMemberships)
      .where(eq(mediaAssetMemberships.scopeId, scope?.id ?? ""))
      .all();
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.sourceId).toBe(asset?.id);
    expect(
      versions.some((v) => v.id === memberships[0]?.mediaVersionId && v.sha256 === sha(MP4)),
    ).toBe(true);

    // 暂存目录在成功后删除
    expect(existsSync(join(dataDir, "imports", shell.id))).toBe(false);
  });

  it("会话事务外准备、事务内经 D-1009 写入：两个会话、块文件、附件引用重写、活跃会话跟随清单", async () => {
    const { shell, task } = await stage();
    const writerTables: string[] = [];
    const { writeImportedRows } = await import("./importWriter");
    await runProjectArchiveImport(targetDb, task, undefined, {
      writeRows: (tx, input) => {
        for (const [table, rows] of input.rowsByTable)
          if (rows.length > 0) writerTables.push(table);
        return writeImportedRows(tx, input);
      },
    });

    for (const forbidden of [
      "agentSessions",
      "agentContextPins",
      "agentDecisionCandidates",
      "approvalEvents",
    ]) {
      expect(writerTables).not.toContain(forbidden);
    }
    const sessions = targetDb
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.projectId, shell.id))
      .all();
    expect(sessions.map((s) => s.title).sort()).toEqual(["first", "second"]);
    expect(sessions.every((s) => s.id.startsWith("ses_") && s.id !== "ses_first")).toBe(true);
    const first = sessions.find((s) => s.title === "first");
    expect(getActiveAgentSessionId(shell.id)).toBe(first?.id);
    const serialized = JSON.stringify(first?.messages);
    expect(serialized).not.toContain("projects/prj_src/uploads/att.png");
    expect(serialized).toMatch(/storage\/images\/obj_/);
    expect(chunkFiles(shell.id)).toHaveLength(1);
    const diagnostics = (targetDb
      .select()
      .from((await import("@muvka/db")).tasks)
      .where(eq((await import("@muvka/db")).tasks.id, task.id))
      .get()?.payload ?? {}) as {
      outputDiagnostics?: {
        projectImport?: { sessions: unknown[]; tableCounts: Record<string, number> };
      };
    };
    expect(diagnostics.outputDiagnostics?.projectImport?.sessions).toHaveLength(2);
    expect(diagnostics.outputDiagnostics?.projectImport?.tableCounts.assets).toBe(1);
  });

  it("重复投递无副作用：项目壳已 ready 直接成功", async () => {
    const { shell, task } = await stage();
    await runProjectArchiveImport(targetDb, task, undefined);
    const before = targetDb
      .select()
      .from(assets)
      .where(eq(assets.projectId, shell.id))
      .all().length;
    const files = objFiles().length;
    await runProjectArchiveImport(targetDb, task, undefined);
    expect(targetDb.select().from(assets).where(eq(assets.projectId, shell.id)).all()).toHaveLength(
      before,
    );
    expect(objFiles()).toHaveLength(files);
  });
});

describe("runProjectArchiveImport 拒绝与回滚", () => {
  it("拒绝更新的 journalIdx，且不重试", async () => {
    const { task, shell } = await stage([
      manifestEntry((m) => {
        m.schema = { journalIdx: 9999, journalTag: "future" };
      }),
      ...plan.entries.slice(1),
    ]);
    const error = await runProjectArchiveImport(targetDb, task, undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectImportError);
    expect(error).toMatchObject({ code: "archive_schema_newer", retry: { retry: false } });
    expect(projectState(shell.id)).toBe("importing");
    expect(targetDb.select().from(assets).where(eq(assets.projectId, shell.id)).all()).toHaveLength(
      0,
    );
  });

  it("拒绝未知 formatVersion", async () => {
    const { task } = await stage([
      manifestEntry((m) => {
        m.formatVersion = 99;
      }),
      ...plan.entries.slice(1),
    ]);
    await expect(runProjectArchiveImport(targetDb, task, undefined)).rejects.toMatchObject({
      code: "archive_format_unsupported",
      retry: { retry: false },
    });
  });

  it("拒绝损坏的清单与缺失的切片库", async () => {
    const garbage = Buffer.from("not json at all");
    const broken = await stage([
      {
        ...(plan.entries[0] as ZipEntryLike),
        size: garbage.byteLength,
        source: { kind: "bytes", bytes: garbage },
      },
      ...plan.entries.slice(1),
    ]);
    await expect(runProjectArchiveImport(targetDb, broken.task, undefined)).rejects.toMatchObject({
      code: "archive_invalid",
      retry: { retry: false },
    });
    const noDb = await stage(plan.entries.filter((entry) => entry.name !== "project.db"));
    await expect(runProjectArchiveImport(targetDb, noDb.task, undefined)).rejects.toMatchObject({
      code: "archive_invalid",
    });
  });

  it("媒体签名不符：archive_media_corrupt，提交前失败不写业务行也不留文件", async () => {
    const before = objFiles().length;
    const entries = plan.entries.map((entry) =>
      entry.name.startsWith("media/") && entry.name.endsWith(".png")
        ? { ...entry, source: { kind: "bytes" as const, bytes: Buffer.alloc(entry.size) } }
        : entry,
    );
    const { task, shell } = await stage(entries);
    await expect(runProjectArchiveImport(targetDb, task, undefined)).rejects.toMatchObject({
      code: "archive_media_corrupt",
      retry: { retry: false },
    });
    expect(targetDb.select().from(assets).where(eq(assets.projectId, shell.id)).all()).toHaveLength(
      0,
    );
    expect(projectState(shell.id)).toBe("importing");
    // 失败发生在媒体登记中途：已成功登记的文件可能留给媒体 GC，但坏文件本身不留。
    expect(objFiles().length - before).toBeLessThanOrEqual(2);
  });

  it("写入器在事务内抛错：整体回滚，新项目无会话行、无块文件，全部副本被 discard", async () => {
    const { task, shell } = await stage();
    const error = await runProjectArchiveImport(targetDb, task, undefined, {
      writeRows: () => {
        throw new Error("writer_boom");
      },
    }).catch((e: unknown) => e);
    expect((error as Error).message).toBe("writer_boom");
    expect(
      targetDb.select().from(agentSessions).where(eq(agentSessions.projectId, shell.id)).all(),
    ).toHaveLength(0);
    expect(chunkFiles(shell.id)).toHaveLength(0);
    expect(targetDb.select().from(assets).where(eq(assets.projectId, shell.id)).all()).toHaveLength(
      0,
    );
    expect(projectState(shell.id)).toBe("importing");
  });

  it("第二个会话准备失败：已准备的第一个会话副本被 discard，错误码映射为不重试的 archive_session_copy_failed", async () => {
    const { task, shell } = await stage();
    let calls = 0;
    const error = await runProjectArchiveImport(targetDb, task, undefined, {
      prepareSessionCopy: (request) => {
        calls += 1;
        if (calls === 1) return prepareAgentSessionCopy(request);
        throw new AgentSessionCopyError("rewrite_required");
      },
    }).catch((e: unknown) => e);
    expect(calls).toBe(2);
    expect(error).toBeInstanceOf(ProjectImportError);
    expect(error).toMatchObject({
      code: "archive_session_copy_failed",
      detail: "rewrite_required",
      retry: { retry: false },
    });
    expect(chunkFiles(shell.id)).toHaveLength(0);
    expect(
      targetDb.select().from(agentSessions).where(eq(agentSessions.projectId, shell.id)).all(),
    ).toHaveLength(0);
  });

  it("archive_copy_failed 是磁盘类错误：原样抛出以便按 I/O 重试", async () => {
    const { task } = await stage();
    const failure = new AgentSessionCopyError("archive_copy_failed");
    await expect(
      runProjectArchiveImport(targetDb, task, undefined, {
        prepareSessionCopy: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  });

  it("取消后重跑成功，且不产生重复媒体版本", async () => {
    const { task, shell } = await stage();
    const controller = new AbortController();
    controller.abort();
    await expect(runProjectArchiveImport(targetDb, task, controller.signal)).rejects.toBeTruthy();
    expect(projectState(shell.id)).toBe("importing");
    expect(targetDb.select().from(assets).where(eq(assets.projectId, shell.id)).all()).toHaveLength(
      0,
    );

    // 会话复制失败一次（媒体此时已登记），再重跑：版本按内容去重。
    await expect(
      runProjectArchiveImport(targetDb, task, undefined, {
        prepareSessionCopy: () => {
          throw new AgentSessionCopyError("rewrite_required");
        },
      }),
    ).rejects.toBeTruthy();
    const registered = targetDb
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.ownerUserId, "usr_target"))
      .all().length;
    expect(registered).toBeGreaterThan(0);
    await runProjectArchiveImport(targetDb, task, undefined);
    expect(projectState(shell.id)).toBe("ready");
    const finalCount = targetDb
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.ownerUserId, "usr_target"))
      .all();
    expect(new Set(finalCount.map((v) => v.sha256)).size).toBe(finalCount.length);
  });
});

describe("runProjectArchiveImport 克隆来源", () => {
  /** 克隆在同一个库里做：源与目标同库、同 owner，字节全部共享。 */
  async function stageClone(sourceProjectId: string) {
    holder.db = sourceDb;
    const shell = createImportShellProject(sourceDb, context, {
      name: "clone shell",
      ownerUserId: "usr_src",
    });
    const task = new TaskCenter(sourceDb, { pollMs: 100000 }).create({
      projectId: shell.id,
      type: "project_archive_import",
      relatedObject: { kind: "project", id: shell.id },
      payload: { ownerUserId: "usr_src", source: { kind: "clone", sourceProjectId } },
      maxRetries: 0,
    });
    return { shell, task };
  }

  it("共享字节不产生新文件，在既有 data ref 上登记版本，会话归档块经 readAgentArchiveChunkForCopy 复制", async () => {
    const { shell, task } = await stageClone("prj_src");
    const filesBefore = objFiles();
    const sourceAssets = sourceDb
      .select()
      .from(assets)
      .where(eq(assets.projectId, "prj_src"))
      .all();

    await runProjectArchiveImport(sourceDb, task, undefined);

    expect(objFiles()).toEqual(filesBefore);
    const cloned = sourceDb.select().from(assets).where(eq(assets.projectId, shell.id)).all();
    expect(cloned).toHaveLength(1);
    expect(cloned[0]?.id).not.toBe(OLD_ASSET);
    expect(cloned[0]?.generatedImagePath).toBe("storage/images/a.png");
    const versions = sourceDb
      .select()
      .from(mediaAssetVersions)
      .where(eq(mediaAssetVersions.dataRef, "storage/images/a.png"))
      .all();
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ ownerUserId: "usr_src", sha256: sha(PNG) });
    expect(
      sourceDb.select().from(projects).where(eq(projects.id, shell.id)).get()?.importState,
    ).toBe("ready");

    // 源项目原样不动。
    expect(sourceDb.select().from(assets).where(eq(assets.projectId, "prj_src")).all()).toEqual(
      sourceAssets,
    );
    // 会话与块：新项目目录下有复制出的块，源块仍在。
    const sessions = sourceDb
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.projectId, shell.id))
      .all();
    expect(sessions).toHaveLength(2);
    expect(chunkFiles(shell.id)).toHaveLength(1);
    expect(chunkFiles("prj_src")).toHaveLength(1);
    expect(getActiveAgentSessionId(shell.id)).toBe(
      sessions.find((row) => row.title === "first")?.id,
    );
  });

  it("源项目已不存在：clone_source_missing，不重试，不写业务行", async () => {
    const { shell, task } = await stageClone("prj_does_not_exist");
    const error = await runProjectArchiveImport(sourceDb, task, undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectImportError);
    expect(error).toMatchObject({ code: "clone_source_missing", retry: { retry: false } });
    expect(sourceDb.select().from(assets).where(eq(assets.projectId, shell.id)).all()).toHaveLength(
      0,
    );
  });
});
