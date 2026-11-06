/**
 * 项目包导入编排（D-1112）：任务 worker `runProjectArchiveImport`，把暂存的项目包还原进已建好的导入项目壳。
 *
 * 数据通道（阶段间检查 `signal`）：
 * 0. 项目壳已 `ready` 直接成功（重复投递无副作用）；
 * 1. 打开来源：包来源读压缩包与清单并校验格式 / 版本，克隆来源直接对源项目做导出规划（不经压缩包）；
 * 2. 打开切片库并按迁移链升级到当前 schema；
 * 3. 媒体登记（`importMedia.ts`）；4. 旧 → 新 id 映射；5. 行重映射（`remap.ts`）；
 * 5b. 事务外对每个会话 `prepareAgentSessionCopy`（D-1009）；
 * 6. 一个同步事务：延迟外键 → 通用写入器 → 项目作用域成员关系 → 各会话 `commit(tx)` → 标 `ready`；
 * 7. 导入报告写进任务输出诊断，成功后删除暂存目录。
 * 不变量：第 6 步之前的任何失败或取消都不写业务行，已准备的会话副本全部 `discard()`，已登记的媒体版本留给媒体 GC；
 * 事务抛错整体回滚并 `discard()` 全部副本；通用写入器从不收到会话类表与审批凭证，会话只经 D-1009 写入。
 * 失败语义：判定类失败抛 `ProjectImportError`（不重试）；磁盘 / 权限类的会话复制失败（`archive_copy_failed`）与其他
 * I/O 错误原样抛出，由任务中心按默认策略重试。
 * 边界：本模块导出函数但不注册 worker、不接终态副作用（`project_import_fail`）；创作首页项目作用域会话与生成血缘不进包。
 */
import { rmSync } from "node:fs";
import * as dbSchema from "@muvka/db";
import {
  type DbTransaction,
  type MuvkaDb,
  dataPath,
  materializeForProvider,
  openSerializedDb,
  projects,
  readSchemaJournalHead,
  runMigrations,
} from "@muvka/db";
import { MAX_GENERATED_MEDIA_BYTES } from "@muvka/shared";
import { type TaskRow, recordTaskOutputDiagnostic } from "@muvka/tasks";
import { eq, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { z } from "zod";
import { readAgentArchiveChunkForCopy } from "../agentArchive";
import {
  AgentSessionCopyError,
  type AgentSessionCopyRequest,
  type AgentSessionCopyResult,
  type PreparedAgentSessionCopy,
  prepareAgentSessionCopy,
} from "../agentConversations";
import { resolveCreationScope } from "../dataObjects/creationThreadCommands";
import { ensureScopeMembership } from "../dataObjects/mediaVersionCommands";
import { markProjectImportState } from "../dataObjects/projectCommands";
import { type ZipArchiveReader, ZipReadError, openZipArchive } from "../zipArchiveReader";
import { ProjectArchiveError, planProjectArchive } from "./exportArchive";
import { ProjectImportError } from "./importErrors";
import {
  type ArchiveMediaRegistration,
  registerArchiveMedia,
  registerCloneMedia,
} from "./importMedia";
import { type ImportWriteResult, writeImportedRows } from "./importWriter";
import {
  PROJECT_ARCHIVE_DB_ENTRY,
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_FORMAT_VERSION,
  PROJECT_ARCHIVE_MANIFEST_ENTRY,
  PROJECT_ARCHIVE_MAX_BYTES,
  PROJECT_ARCHIVE_MAX_ENTRIES,
  type ProjectArchiveManifest,
  ProjectArchiveManifestSchema,
} from "./manifest";
import { PROJECT_DATA_MAP } from "./registry";
import { buildArchiveIdMap, createRemapContext, remapRow } from "./remap";
import { type SliceRow, readProjectRows } from "./slice";

/** 清单条目的读取上限（字节）。 */
const MANIFEST_MAX_BYTES = 16 * 1024 * 1024;
/** 会话归档块（小文本）的读取上限（字节）。 */
const CHUNK_MAX_BYTES = 32 * 1024 * 1024;

/** 读压缩包的全量上限：条目数、总字节、单条目字节与压缩比。 */
const PROJECT_ARCHIVE_ZIP_LIMITS = {
  maxEntries: PROJECT_ARCHIVE_MAX_ENTRIES + 2,
  maxTotalUncompressedBytes: PROJECT_ARCHIVE_MAX_BYTES,
  maxEntryUncompressedBytes: MAX_GENERATED_MEDIA_BYTES,
  maxCompressionRatio: 50,
};

const PayloadSchema = z.object({
  ownerUserId: z.string().min(1),
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("archive"), stagedPath: z.string().min(1) }),
    z.object({ kind: z.literal("clone"), sourceProjectId: z.string().min(1) }),
  ]),
});

/** worker 的可注入依赖；缺省走真实实现，测试用来注入失败。 */
export interface ProjectArchiveImportDeps {
  prepareSessionCopy?: (request: AgentSessionCopyRequest) => Promise<PreparedAgentSessionCopy>;
  writeRows?: typeof writeImportedRows;
}

/** 单个会话的导入报告项。 */
interface SessionReport {
  sessionId: string;
  copied: AgentSessionCopyResult["copied"];
  interruptedTurnId: string | null;
  unavailableChunks: number;
}

/** 打开后的导入来源：清单、切片库与按旧 ref 取归档块的读取器。 */
interface OpenedSource {
  manifest: ProjectArchiveManifest;
  slice: MuvkaDb;
  readChunk: (ref: string) => Promise<Buffer | null>;
  registerMedia: (
    db: MuvkaDb,
    ownerUserId: string,
    signal?: AbortSignal,
  ) => Promise<ArchiveMediaRegistration>;
  close: () => Promise<void>;
}

/** ZIP 读取失败映射：中止原样抛出，其余都是包本身的问题。 */
function archiveInvalid(error: unknown, detail: string): never {
  if (error instanceof ZipReadError && error.code === "zip_aborted") throw error;
  if (error instanceof ProjectImportError) throw error;
  if (error instanceof ZipReadError)
    throw new ProjectImportError("archive_invalid", `${detail}:${error.code}`);
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
    throw new ProjectImportError("archive_invalid", `${detail}:missing_file`);
  }
  throw error;
}

function parseManifest(bytes: Buffer): ProjectArchiveManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ProjectImportError("archive_invalid", "manifest_not_json");
  }
  if (raw && typeof raw === "object") {
    const head = raw as { format?: unknown; formatVersion?: unknown };
    if (
      head.format !== PROJECT_ARCHIVE_FORMAT ||
      head.formatVersion !== PROJECT_ARCHIVE_FORMAT_VERSION
    ) {
      throw new ProjectImportError("archive_format_unsupported");
    }
  }
  const parsed = ProjectArchiveManifestSchema.safeParse(raw);
  if (!parsed.success) throw new ProjectImportError("archive_invalid", "manifest_schema");
  return parsed.data;
}

/** 打开包来源：读清单、校验、升级切片库。 */
async function openArchiveSource(
  source: { kind: "archive"; stagedPath: string },
  signal?: AbortSignal,
): Promise<OpenedSource> {
  let reader: ZipArchiveReader;
  try {
    reader = await openZipArchive(
      { kind: "file", path: materializeForProvider(source.stagedPath) },
      PROJECT_ARCHIVE_ZIP_LIMITS,
      signal ? { signal } : {},
    );
  } catch (error) {
    return archiveInvalid(error, "open");
  }
  try {
    const manifest = parseManifest(
      await reader.readEntry(PROJECT_ARCHIVE_MANIFEST_ENTRY, {
        maxBytes: MANIFEST_MAX_BYTES,
        ...(signal ? { signal } : {}),
      }),
    );
    if (manifest.schema.journalIdx > readSchemaJournalHead().idx) {
      throw new ProjectImportError("archive_schema_newer");
    }
    const dbBytes = await reader.readEntry(PROJECT_ARCHIVE_DB_ENTRY, {
      maxBytes: MAX_GENERATED_MEDIA_BYTES,
      ...(signal ? { signal } : {}),
    });
    const slice = openSerializedDb(dbBytes);
    try {
      runMigrations(slice);
    } catch (error) {
      slice.$client.close();
      throw error;
    }
    const chunkEntryByRef = new Map(manifest.chunks.map((chunk) => [chunk.ref, chunk.entry]));
    return {
      manifest,
      slice,
      readChunk: async (ref) => {
        const entry = chunkEntryByRef.get(ref);
        if (!entry) return null;
        try {
          return await reader.readEntry(entry, {
            maxBytes: CHUNK_MAX_BYTES,
            ...(signal ? { signal } : {}),
          });
        } catch (error) {
          if (error instanceof ZipReadError && error.code === "zip_aborted") throw error;
          return null;
        }
      },
      registerMedia: (db, ownerUserId, abort) =>
        registerArchiveMedia(db, reader, manifest, {
          ownerUserId,
          ...(abort ? { signal: abort } : {}),
        }),
      close: () => reader.close(),
    };
  } catch (error) {
    await reader.close().catch(() => {});
    return archiveInvalid(error, "read");
  }
}

/**
 * 打开克隆来源：直接对源项目做导出规划（读事务内取快照）得到清单与切片库字节，不经压缩包；
 * 媒体登记不复制字节，会话归档块显式用归档 owner 的读取函数（切片库不能用缺省读取器）。
 */
async function openCloneSource(
  db: MuvkaDb,
  source: { kind: "clone"; sourceProjectId: string },
): Promise<OpenedSource> {
  let plan: Awaited<ReturnType<typeof planProjectArchive>>;
  try {
    plan = await planProjectArchive(db, source.sourceProjectId);
  } catch (error) {
    if (error instanceof ProjectArchiveError) {
      throw new ProjectImportError(
        error.code === "project_not_found" ? "clone_source_missing" : "archive_invalid",
        error.code,
      );
    }
    throw error;
  }
  const dbEntry = plan.entries.find((entry) => entry.name === PROJECT_ARCHIVE_DB_ENTRY);
  if (!dbEntry || dbEntry.source.kind !== "bytes") {
    throw new ProjectImportError("archive_invalid", "clone_slice_missing");
  }
  const slice = openSerializedDb(dbEntry.source.bytes);
  try {
    runMigrations(slice);
  } catch (error) {
    slice.$client.close();
    throw error;
  }
  return {
    manifest: plan.manifest,
    slice,
    readChunk: (ref) => readAgentArchiveChunkForCopy(source.sourceProjectId, ref),
    registerMedia: (target, ownerUserId) =>
      registerCloneMedia(target, plan.manifest, {
        ownerUserId,
        sourceProjectId: source.sourceProjectId,
      }),
    close: async () => {},
  };
}

function tableOf(name: string): (SQLiteTable & { id: Parameters<typeof eq>[0] }) | undefined {
  return (dbSchema as unknown as Record<string, unknown>)[name] as never;
}

/** 目标库里全局表是否有这一行（`refGlobal` 判定）。 */
function globalRowExists(db: MuvkaDb, table: string, id: string): boolean {
  const target = tableOf(table);
  if (!target) return false;
  return db.select().from(target).where(eq(target.id, id)).get() !== undefined;
}

function discardAll(prepared: readonly PreparedAgentSessionCopy[]): void {
  for (const copy of prepared) {
    try {
      copy.discard();
    } catch {
      // 清理是尽力而为；块文件残留不影响库的一致性。
    }
  }
}

function aborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

/**
 * 执行一次项目包导入（`source.kind = "archive"`）。目标项目壳是 `task.projectId`；
 * 壳不存在（项目已被彻底删除）时没有可还原的对象，直接结束。
 */
export async function runProjectArchiveImport(
  db: MuvkaDb,
  task: TaskRow,
  signal?: AbortSignal,
  deps: ProjectArchiveImportDeps = {},
): Promise<void> {
  const parsed = PayloadSchema.safeParse(task.payload);
  if (!parsed.success) throw new ProjectImportError("archive_invalid", "task_payload");
  const { ownerUserId, source: sourceSpec } = parsed.data;
  const shell = db.select().from(projects).where(eq(projects.id, task.projectId)).get();
  if (!shell || shell.importState === "ready") return;
  aborted(signal);

  const opened =
    sourceSpec.kind === "archive"
      ? await openArchiveSource(sourceSpec, signal)
      : await openCloneSource(db, sourceSpec);
  const prepared: PreparedAgentSessionCopy[] = [];
  try {
    aborted(signal);
    const { manifest, slice } = opened;
    const sliceProjects = slice.select().from(projects).all();
    if (sliceProjects.length !== 1) throw new ProjectImportError("archive_invalid", "project_rows");
    const oldProjectId = (sliceProjects[0] as { id: string }).id;
    const sliceRows = readProjectRows(slice, oldProjectId);

    const media = await opened.registerMedia(db, ownerUserId, signal);
    aborted(signal);

    const idMap = buildArchiveIdMap(sliceRows, shell.id);
    const ctx = createRemapContext({
      projectId: shell.id,
      ownerUserId,
      idMap,
      refMap: media.refMap,
      versionMap: media.versionMap,
      globalExists: (table, id) => globalRowExists(db, table, id),
    });
    const remapped = new Map<string, SliceRow[]>();
    for (const [table, rows] of sliceRows) {
      if (PROJECT_DATA_MAP[table]?.mode !== "include") continue;
      remapped.set(
        table,
        rows.map((row) => remapRow(table, row, ctx)),
      );
    }

    // 5b. 会话副本：事务外依次准备；任一失败先 discard 已准备的全部。
    const prepare = deps.prepareSessionCopy ?? prepareAgentSessionCopy;
    const sessionRows = sliceRows.get("agentSessions") ?? [];
    for (const row of sessionRows) {
      aborted(signal);
      const oldSessionId = row.id as string;
      try {
        prepared.push(
          await prepare({
            source: {
              db: slice,
              projectId: oldProjectId,
              sessionId: oldSessionId,
              readChunk: opened.readChunk,
            },
            target: {
              projectId: shell.id,
              sessionId: idMap.get(oldSessionId) as string,
              makeActive: oldSessionId === manifest.activeSessionId,
            },
            throughTurnId: null,
            rewrite: {
              text: ctx.rewrite,
              episodeId: (id) => idMap.get(id) ?? null,
              confirmedMemoryId: (id) => idMap.get(id) ?? null,
            },
          }),
        );
      } catch (error) {
        discardAll(prepared);
        if (error instanceof AgentSessionCopyError && error.code !== "archive_copy_failed") {
          throw new ProjectImportError("archive_session_copy_failed", error.code);
        }
        throw error;
      }
    }
    aborted(signal);

    // 6. 写入：一个同步事务，全有或全无。
    const writeRows = deps.writeRows ?? writeImportedRows;
    let written: ImportWriteResult | undefined;
    const results: AgentSessionCopyResult[] = [];
    try {
      db.transaction((tx: DbTransaction) => {
        tx.run(sql`PRAGMA defer_foreign_keys = ON`);
        written = writeRows(tx, { shellProjectId: shell.id, rowsByTable: remapped });
        if (manifest.scopeMembers.length > 0) {
          // `resolveCreationScope` 内部用 `db.$client`，事务句柄没有它；外层句柄与事务同一连接，同样被回滚。
          const scope = resolveCreationScope(db, ownerUserId, {
            kind: "project",
            projectId: shell.id,
          });
          if (!scope.ok) throw new Error(`import_scope_failed:${scope.code}`);
          for (const member of manifest.scopeMembers) {
            const mediaVersionId = media.versionMap.get(member.versionId);
            if (!mediaVersionId) continue;
            const result = ensureScopeMembership(db, {
              scopeId: scope.value.id,
              mediaVersionId,
              sourceKind: member.sourceKind,
              sourceId: ctx.rewrite(member.sourceId),
            });
            if (!result.ok) throw new Error(`import_membership_failed:${result.kind}`);
          }
        }
        for (const copy of prepared) results.push(copy.commit(tx));
        markProjectImportState(tx, shell.id, "ready");
      });
    } catch (error) {
      discardAll(prepared);
      throw error;
    }

    // 7. 收尾：报告与暂存清理。
    const sessions: SessionReport[] = results.map((result) => ({
      sessionId: result.sessionId,
      copied: result.copied,
      interruptedTurnId: result.interruptedTurnId,
      unavailableChunks: [...result.chunkRefMap.values()].filter((ref) => ref === null).length,
    }));
    const sourceCandidates = (sliceRows.get("agentDecisionCandidates") ?? []).length;
    const copiedCandidates = sessions.reduce(
      (sum, item) => sum + item.copied.decisionCandidates,
      0,
    );
    recordTaskOutputDiagnostic(db, task, "projectImport", {
      tableCounts: written?.inserted ?? {},
      missingMedia: manifest.missingMedia.length,
      unresolvedRefs: ctx.report.unresolved.length,
      missingVersions: ctx.report.missingVersions.length,
      clearedGlobals: ctx.report.clearedGlobals.length,
      droppedColumns: written?.droppedColumns ?? [],
      excludedTables: Object.entries(PROJECT_DATA_MAP)
        .filter(([, policy]) => policy.mode === "exclude")
        .map(([name]) => name),
      sessions,
      unavailableChunks: sessions.reduce((sum, item) => sum + item.unavailableChunks, 0),
      skippedDecisionCandidates: Math.max(0, sourceCandidates - copiedCandidates),
    });
  } catch (error) {
    // 读包阶段（媒体流、归档块）里的压缩包错误同样是包本身的问题。
    if (error instanceof ZipReadError && error.code !== "zip_aborted") {
      throw new ProjectImportError("archive_invalid", `read:${error.code}`);
    }
    throw error;
  } finally {
    opened.slice.$client.close();
    await opened.close().catch(() => {});
  }
  try {
    rmSync(dataPath("imports", shell.id), { recursive: true, force: true });
  } catch {
    // 暂存清理是尽力而为；项目彻底删除时 `purgeProject` 会再清一次。
  }
}
