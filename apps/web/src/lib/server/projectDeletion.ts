/**
 * 项目回收站与彻底清除：软删除（打 `deletedAt`、取消生产运行与任务）、恢复、purge（删业务行 + 删本地媒体文件）。
 *
 * 数据通道：路由与 `dataObjects/projectCommands.ts`（那里校验归属）→ 本模块 → `projects` 等业务表 + 本地文件。
 * 隔离：本模块只收 `projectId`，不做归属校验；调用方必须先确认项目属于当前用户。
 * 顺序：purge 在同一个事务里先取消并清生产运行，再按子表→父表删业务行；删文件放在事务之后，
 * 逐条记录失败（行已删，文件可能残留）并回给调用方。
 * 不变量：软删除不动字节；只有位于 `allowedMediaRoots` 内的本地文件会删，远端 URL 一律跳过。
 * 单位：字节。
 */

import { existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import * as dbSchema from "@muvka/db";
import {
  type MuvkaDb,
  agentContextPins,
  agentDecisionCandidates,
  agentSessions,
  assets,
  chapterEvents,
  chapters,
  characterBios,
  creativeMemory,
  dataPath,
  deliveryCompilationMembers,
  deliveryCompilations,
  deliveryTimelineItems,
  deliveryTimelines,
  derivedAssets,
  directorStyles,
  episodeCharacterBindings,
  episodeOutlines,
  episodeProductionWorkspaces,
  episodeRevisionHeads,
  imageFlows,
  materializeForProvider,
  mediaAssetVersions,
  mediaCandidateSources,
  mediaCandidates,
  modelBindings,
  novelMemory,
  novels,
  operationCommandReceipts,
  operationEdges,
  operationNodeRevisions,
  productionWorkspaces,
  projectSoundChoices,
  projects,
  promoBatchRuns,
  referenceBreakdownShots,
  referenceBreakdowns,
  reviewAnnotations,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  settings,
  soundLibraryEntries,
  storyBible,
  storyboardAssets,
  storyboardReferenceSuggestions,
  storyboards,
  tasks,
  usageRecords,
  versionSnapshots,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
  voiceProfiles,
  workflowDefinitions,
  worldbuilding,
} from "@muvka/db";
import { now } from "@muvka/shared";
import type { TaskCenter } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { purgeProjectContinuityGenerationAcks } from "./dataObjects/continuityGenerationAckCommands";
import {
  cancelProjectProductionRuns,
  purgeProjectProductionRuns,
} from "./dataObjects/productionRunCommands";
import { type MediaRefKindSpec, projectMediaRefColumns } from "./projectArchive/registry";
import { allowedMediaRoots } from "./storage";

/** 媒体种类；也是 purge 时可选的处理范围。 */
export type ProjectMediaKind = "image" | "video" | "audio";
/** `trash` = 已进回收站、数据还在（可恢复）；`purge` = 待彻底清除或已清除。 */
export type DeleteMode = "trash" | "purge";
type DbTransaction = Parameters<Parameters<MuvkaDb["transaction"]>[0]>[0];
type ProjectDeletionDb = MuvkaDb | DbTransaction;

/** 删除预览：模式、软删除时间与三类媒体的统计。 */
export interface ProjectDeletionPreview {
  projectId: string;
  /** 由当前 `deletedAt` 推断，不代表将要执行哪种操作。 */
  mode: DeleteMode;
  /** 0 = 不在回收站；否则是软删除时间（ms）。 */
  deletedAt: number;
  /** 每种媒体的引用数、存在文件的总字节数、缺失文件数。 */
  media: Record<ProjectMediaKind, { count: number; bytes: number; missingCount: number }>;
}

/** purge 结果：释放字节数、删除文件数与删除失败清单。 */
export interface ProjectPurgeResult {
  ok: true;
  /** 真正删掉的本地文件字节数；远端 URL 与不存在的文件不计入。 */
  releasedBytes: number;
  deletedFiles: number;
  /** 删除失败的条目及原因；业务行此时已删，失败只影响磁盘残留。 */
  failedFiles: { path: string; reason: string }[];
}

interface MediaRef {
  kind: ProjectMediaKind;
  /** 本地路径、data-root 相对路径或远端 URL；远端 URL 在删除阶段被跳过。 */
  path: string;
}

/** assets.type 未知或 mediaKind 缺失时按扩展名兜底推断（大小写不敏感）。 */
const LOCAL_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
const LOCAL_VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov"]);
const LOCAL_AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg"]);
/** 固定顺序，保证预览与筛选输出稳定。 */
const MEDIA_KINDS: ProjectMediaKind[] = ["image", "video", "audio"];

/**
 * 预览删除影响：统计项目引用的媒体数量、存在文件的字节数与缺失数。
 *
 * 项目行不存在时返回 mode `purge`、`deletedAt` 0、全 0 的媒体统计（调用方通常已先做过归属校验）。
 */
export function previewProjectDeletion(db: MuvkaDb, projectId: string): ProjectDeletionPreview {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  const media = emptySummary();
  if (!project) return { projectId, mode: "purge", deletedAt: 0, media };
  for (const ref of collectProjectMediaRefs(db, projectId)) {
    const normalized = inspectLocalFile(db, ref.path);
    media[ref.kind].count += 1;
    if (normalized.exists) media[ref.kind].bytes += normalized.bytes;
    else media[ref.kind].missingCount += 1;
  }
  return {
    projectId,
    mode: project.deletedAt > 0 ? "purge" : "trash",
    deletedAt: project.deletedAt,
    media,
  };
}

/**
 * 软删除：事务内取消未完结的生产运行并把 `deletedAt` 置为 now，提交后才取消该项目在 TaskCenter 里的任务。
 *
 * 已在回收站的项目不会被重复改动（更新条件带 `deletedAt = 0`）。`purgeMediaKinds` 记录删除时选择的
 * 「以后要清哪几类媒体」，purge 不带参数时按它执行。返回删除后的预览。
 */
export function moveProjectToTrash(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  projectId: string,
  purgeMediaKinds: ProjectMediaKind[],
): ProjectDeletionPreview {
  const timestamp = now();
  db.transaction((tx) => {
    cancelProjectProductionRuns(tx, projectId);
    tx.update(projects)
      .set({
        deletedAt: timestamp,
        purgeMediaKinds: normalizeMediaKinds(purgeMediaKinds),
        updatedAt: timestamp,
      })
      .where(and(eq(projects.id, projectId), eq(projects.deletedAt, 0)))
      .run();
  });
  taskCenter.cancelAll(projectId);
  console.info("[project-deletion] moved_to_trash", { projectId, purgeMediaKinds });
  return previewProjectDeletion(db, projectId);
}

/** 恢复：清掉 `deletedAt` 与记录的 `purgeMediaKinds`；不校验归属，也不恢复已删的文件。 */
export function restoreProject(db: MuvkaDb, projectId: string): { ok: true } {
  db.update(projects)
    .set({ deletedAt: 0, purgeMediaKinds: [], updatedAt: now() })
    .where(eq(projects.id, projectId))
    .run();
  console.info("[project-deletion] restored", { projectId });
  return { ok: true };
}

/**
 * 彻底清除：取消任务、在事务里清生产运行并删业务行，然后删除选中的本地媒体文件。
 *
 * `selectedMediaKinds` 缺省时用软删除时记录的 `purgeMediaKinds`；两者都为空表示不删任何媒体文件，
 * 只清数据库行。返回文件删除统计与失败清单；文件删除失败不会回滚已删的业务行。
 * 重复调用是空操作（行与文件都不在），仍返回 `ok: true`。
 */
export function purgeProject(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  projectId: string,
  selectedMediaKinds?: ProjectMediaKind[],
): ProjectPurgeResult {
  const project = db.select().from(projects).where(eq(projects.id, projectId)).get();
  const mediaKinds = normalizeMediaKinds(
    selectedMediaKinds ?? parseStoredMediaKinds(project?.purgeMediaKinds),
  );
  const refs = collectProjectMediaRefs(db, projectId).filter((ref) =>
    mediaKinds.includes(ref.kind),
  );
  const auxiliaryRefs = collectProjectAuxiliaryFileRefs(db, projectId);

  db.transaction((tx) => {
    cancelProjectProductionRuns(tx, projectId);
    purgeProjectProductionRuns(tx, projectId);
    deleteProjectRows(tx, projectId);
  });
  // 数据提交后才中止内存 worker；数据库失败不能取消仍保留项目的任务。
  taskCenter.cancelAll(projectId);

  const fileResult = deleteLocalFiles(db, [...refs.map((ref) => ref.path), ...auxiliaryRefs]);
  removeImportStaging(projectId, fileResult.failedFiles);
  console.info("[project-deletion] purged", {
    projectId,
    mediaKinds,
    releasedBytes: fileResult.releasedBytes,
    deletedFiles: fileResult.deletedFiles,
    failedFiles: fileResult.failedFiles.length,
  });
  return { ok: true, ...fileResult };
}

/**
 * 删除项目包导入的暂存目录 `imports/<projectId>/`（上传暂存的压缩包在这里）；尽力而为，
 * 失败计入文件删除失败清单、不回滚已删的行。目录不存在是空操作。
 */
function removeImportStaging(
  projectId: string,
  failedFiles: { path: string; reason: string }[],
): void {
  const dir = dataPath("imports", projectId);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    failedFiles.push({
      path: dir,
      reason: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * 汇总项目内全部媒体引用，按 `kind:path` 去重；不判断文件是否存在。
 *
 * 要收集哪些表的哪些列不在这里维护：全部从项目数据地图派生（`projectArchive/registry.ts`），
 * 新增含媒体路径的列只改那里，彻底删除与归档两侧同时生效。
 */
export function collectProjectMediaRefs(db: MuvkaDb, projectId: string): MediaRef[] {
  const refs: MediaRef[] = [];
  const rowsByTable = new Map<string, Record<string, unknown>[]>();
  for (const { table, column, spec } of projectMediaRefColumns()) {
    let rows = rowsByTable.get(table);
    if (!rows) {
      const target = dbSchema[table as keyof typeof dbSchema] as unknown as SQLiteTable & {
        projectId: Parameters<typeof eq>[0];
      };
      rows = db.select().from(target).where(eq(target.projectId, projectId)).all() as Record<
        string,
        unknown
      >[];
      rowsByTable.set(table, rows);
    }
    for (const row of rows) {
      if (spec.onlyWhen && !spec.onlyWhen.in.includes(String(row[spec.onlyWhen.column]))) continue;
      const kind = resolveRefKind(spec.kind, row, column);
      if (!kind) continue;
      const value = row[column];
      if (spec.list) {
        if (Array.isArray(value)) for (const item of value) addRef(refs, kind, item as string);
      } else {
        addRef(refs, kind, value as string | null | undefined);
      }
    }
  }
  return dedupeRefs(refs);
}

/** 按列声明解析一行的媒体种类；`skip` 与无法判定返回 null。 */
function resolveRefKind(
  spec: MediaRefKindSpec,
  row: Record<string, unknown>,
  column: string,
): ProjectMediaKind | null {
  if (typeof spec === "string") return spec;
  const mapped = spec.map[String(row[spec.byColumn])];
  if (mapped) return mapped;
  if (spec.fallback === "skip") return null;
  if (spec.fallback === "infer_path") {
    return inferKindFromPath(row[column] as string | null) ?? "image";
  }
  return spec.fallback;
}

/** Agent 会话的 chunk 文件：不在业务表的路径列里，但存在磁盘上，purge 时要一起删。 */
function collectProjectAuxiliaryFileRefs(db: MuvkaDb, projectId: string): string[] {
  return [
    ...db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.projectId, projectId))
      .all()
      .flatMap((row) => row.chunks.map((chunk) => chunk.path)),
  ];
}

/**
 * 删除项目的全部业务行，必须在同一个事务里调用。
 *
 * 顺序：先删关联与子表（画布 join、候选、成员关系），再删主数据，然后删 tasks、usage 与 projects 行；
 * 反过来会留下悬挂引用。`settings` 里只删该项目的活动会话键，不动全局配置。
 */
function deleteProjectRows(db: ProjectDeletionDb, projectId: string): void {
  db.delete(operationEdges).where(eq(operationEdges.projectId, projectId)).run();
  db.delete(operationNodeRevisions).where(eq(operationNodeRevisions.projectId, projectId)).run();
  db.delete(operationCommandReceipts)
    .where(eq(operationCommandReceipts.projectId, projectId))
    .run();
  db.delete(workflowDefinitions).where(eq(workflowDefinitions.projectId, projectId)).run();
  // 合集成员以 restrict 外键引用时间线、输出候选、门禁运行与剧集，必须先于它们；成员先于合集。
  db.delete(deliveryCompilationMembers)
    .where(eq(deliveryCompilationMembers.projectId, projectId))
    .run();
  db.delete(deliveryCompilations).where(eq(deliveryCompilations.projectId, projectId)).run();
  // 声音选择先于素材条目、条目先于媒体版本：它们按 restrict 外键引用下游行。
  db.delete(projectSoundChoices).where(eq(projectSoundChoices.projectId, projectId)).run();
  db.delete(soundLibraryEntries).where(eq(soundLibraryEntries.projectId, projectId)).run();
  db.delete(deliveryTimelineItems).where(eq(deliveryTimelineItems.projectId, projectId)).run();
  db.delete(deliveryTimelines).where(eq(deliveryTimelines.projectId, projectId)).run();
  db.delete(episodeCharacterBindings)
    .where(eq(episodeCharacterBindings.projectId, projectId))
    .run();
  // 建议先于镜头与拉片、镜头先于拉片：它们按外键引用上游行，且建议还引用分镜（分镜在后面删）。
  db.delete(storyboardReferenceSuggestions)
    .where(eq(storyboardReferenceSuggestions.projectId, projectId))
    .run();
  db.delete(referenceBreakdownShots).where(eq(referenceBreakdownShots.projectId, projectId)).run();
  db.delete(referenceBreakdowns).where(eq(referenceBreakdowns.projectId, projectId)).run();
  db.delete(videoTrackReferences).where(eq(videoTrackReferences.projectId, projectId)).run();
  db.delete(videoTrackStoryboards).where(eq(videoTrackStoryboards.projectId, projectId)).run();
  db.delete(storyboardAssets).where(eq(storyboardAssets.projectId, projectId)).run();
  db.delete(scriptEpisodeAssets).where(eq(scriptEpisodeAssets.projectId, projectId)).run();
  db.delete(videoCandidates).where(eq(videoCandidates.projectId, projectId)).run();
  db.delete(mediaCandidateSources).where(eq(mediaCandidateSources.projectId, projectId)).run();
  db.delete(mediaCandidates).where(eq(mediaCandidates.projectId, projectId)).run();
  db.delete(videoTracks).where(eq(videoTracks.projectId, projectId)).run();
  db.delete(storyboards).where(eq(storyboards.projectId, projectId)).run();
  db.delete(derivedAssets).where(eq(derivedAssets.projectId, projectId)).run();
  db.delete(assets).where(eq(assets.projectId, projectId)).run();
  // assets.voice_profile_id 引用音色库，必须等角色资产删完再删 profile。
  db.delete(voiceProfiles).where(eq(voiceProfiles.projectId, projectId)).run();
  db.delete(imageFlows).where(eq(imageFlows.projectId, projectId)).run();
  db.delete(episodeProductionWorkspaces)
    .where(eq(episodeProductionWorkspaces.projectId, projectId))
    .run();
  db.delete(productionWorkspaces).where(eq(productionWorkspaces.projectId, projectId)).run();
  db.delete(reviewAnnotations).where(eq(reviewAnnotations.projectId, projectId)).run();
  db.delete(episodeRevisionHeads).where(eq(episodeRevisionHeads.projectId, projectId)).run();
  db.delete(scriptEpisodes).where(eq(scriptEpisodes.projectId, projectId)).run();
  db.delete(scriptWorkspaces).where(eq(scriptWorkspaces.projectId, projectId)).run();
  db.delete(episodeOutlines).where(eq(episodeOutlines.projectId, projectId)).run();
  db.delete(chapterEvents).where(eq(chapterEvents.projectId, projectId)).run();
  db.delete(chapters).where(eq(chapters.projectId, projectId)).run();
  db.delete(storyBible).where(eq(storyBible.projectId, projectId)).run();
  db.delete(novelMemory).where(eq(novelMemory.projectId, projectId)).run();
  db.delete(novels).where(eq(novels.projectId, projectId)).run();
  db.delete(characterBios).where(eq(characterBios.projectId, projectId)).run();
  db.delete(worldbuilding).where(eq(worldbuilding.projectId, projectId)).run();
  db.delete(agentDecisionCandidates).where(eq(agentDecisionCandidates.projectId, projectId)).run();
  db.delete(agentContextPins).where(eq(agentContextPins.projectId, projectId)).run();
  db.delete(creativeMemory).where(eq(creativeMemory.projectId, projectId)).run();
  db.delete(directorStyles).where(eq(directorStyles.projectId, projectId)).run();
  db.delete(versionSnapshots).where(eq(versionSnapshots.projectId, projectId)).run();
  db.delete(agentSessions).where(eq(agentSessions.projectId, projectId)).run();
  db.delete(tasks).where(eq(tasks.projectId, projectId)).run();
  db.delete(promoBatchRuns).where(eq(promoBatchRuns.projectId, projectId)).run();
  db.delete(usageRecords).where(eq(usageRecords.projectId, projectId)).run();
  db.delete(modelBindings).where(eq(modelBindings.projectId, projectId)).run();
  purgeProjectContinuityGenerationAcks(db, projectId);
  db.delete(settings)
    .where(eq(settings.key, `agent.activeSession.${projectId}`))
    .run();
  db.delete(projects).where(eq(projects.id, projectId)).run();
}

/**
 * 删除本地文件，返回释放的字节数、删除个数与失败清单（`outside_data_root` 或系统错误信息）。
 *
 * 远端 URL 与不存在的路径跳过；逐个文件独立容错，一个失败不影响其余文件。
 */
function deleteLocalFiles(
  db: MuvkaDb,
  paths: string[],
): {
  releasedBytes: number;
  deletedFiles: number;
  failedFiles: { path: string; reason: string }[];
} {
  let releasedBytes = 0;
  let deletedFiles = 0;
  const failedFiles: { path: string; reason: string }[] = [];
  // 项目删除不拥有全局版本的生命周期。版本行由媒体 GC 判断零引用和保留期；
  // 本入口只收回既没有存活项目引用、也没有版本持有者的旧媒体。
  const retainedPaths = new Set<string>();
  try {
    const retainedRefs = db
      .select({ path: mediaAssetVersions.dataRef })
      .from(mediaAssetVersions)
      .all()
      .map((row) => row.path);
    for (const project of db.select({ id: projects.id }).from(projects).all()) {
      retainedRefs.push(
        ...collectProjectMediaRefs(db, project.id).map((ref) => ref.path),
        ...collectProjectAuxiliaryFileRefs(db, project.id),
      );
    }
    for (const ref of retainedRefs) {
      const inspected = inspectLocalFile(db, ref);
      if (inspected.fullPath) retainedPaths.add(inspected.fullPath);
    }
  } catch {
    // 无法证明没有持有者时保留文件，并让调用方看到未执行回收的原因。
    return {
      releasedBytes: 0,
      deletedFiles: 0,
      failedFiles: uniqueStrings(paths).map((path) => ({ path, reason: "reference_check_failed" })),
    };
  }
  for (const path of uniqueStrings(paths)) {
    const inspected = inspectLocalFile(db, path);
    if (inspected.remote || !inspected.exists) continue;
    if (!inspected.safe || !inspected.fullPath) {
      failedFiles.push({ path, reason: "outside_data_root" });
      continue;
    }
    if (retainedPaths.has(inspected.fullPath)) continue;
    try {
      rmSync(inspected.fullPath, { force: true });
      releasedBytes += inspected.bytes;
      deletedFiles += 1;
    } catch (error) {
      failedFiles.push({ path, reason: error instanceof Error ? error.message : "delete_failed" });
    }
  }
  return { releasedBytes, deletedFiles, failedFiles };
}

/**
 * 判定一个路径指向的本地文件：`remote` 表示 http/data/blob 前缀（永不删）；`safe` 表示 realpath
 * 解析后落在 `allowedMediaRoots` 内，防符号链接逃逸出 Data Root；`bytes` 单位字节。
 * 路径解析失败按「不存在」处理——`exists: false` 让调用方直接跳过，`safe` 在这种情况不会被用到。
 */
function inspectLocalFile(
  db: MuvkaDb,
  path: string,
): { remote: boolean; safe: boolean; exists: boolean; bytes: number; fullPath?: string } {
  if (/^(https?:|data:|blob:)/i.test(path)) {
    return { remote: true, safe: false, exists: false, bytes: 0 };
  }
  try {
    const full = realpathSync(materializeForProvider(path));
    const roots = allowedMediaRoots(db);
    const safe = roots.some((root) => full === root || full.startsWith(root + sep));
    if (!safe || !existsSync(full))
      return { remote: false, safe, exists: false, bytes: 0, fullPath: full };
    const stat = statSync(full);
    return {
      remote: false,
      safe,
      exists: stat.isFile(),
      bytes: stat.isFile() ? stat.size : 0,
      fullPath: full,
    };
  } catch {
    return { remote: false, safe: true, exists: false, bytes: 0 };
  }
}

/** 去重并固定为 image/video/audio 顺序，丢掉未知值；用于稳定预览与筛选输出。 */
function normalizeMediaKinds(values: ProjectMediaKind[]): ProjectMediaKind[] {
  return MEDIA_KINDS.filter((kind) => values.includes(kind));
}

/** 兼容 `purgeMediaKinds` 列的两种存法：数组（内存与新库）与 JSON 字符串（旧库列默认 `[]`）；坏数据返回空。 */
function parseStoredMediaKinds(value: ProjectMediaKind[] | string | undefined): ProjectMediaKind[] {
  if (Array.isArray(value)) return value.filter(isMediaKind);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isMediaKind);
  } catch {
    return [];
  }
}

/** 空预览骨架：三类媒体都是 0，用于项目不存在或还没有引用时。 */
function emptySummary(): ProjectDeletionPreview["media"] {
  return {
    image: { count: 0, bytes: 0, missingCount: 0 },
    video: { count: 0, bytes: 0, missingCount: 0 },
    audio: { count: 0, bytes: 0, missingCount: 0 },
  };
}

/** 只接受非空路径并 trim；`null`/`undefined`/纯空白忽略。 */
function addRef(refs: MediaRef[], kind: ProjectMediaKind, path: string | null | undefined): void {
  if (path?.trim()) refs.push({ kind, path: path.trim() });
}

/** 按 `kind:path` 去重，保留首次出现的顺序。 */
function dedupeRefs(refs: MediaRef[]): MediaRef[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.kind}:${ref.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 去重并丢掉纯空白项，保持首次出现的顺序。 */
function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim()))];
}

/** 类型守卫：值是不是三种媒体之一。 */
function isMediaKind(value: string): value is ProjectMediaKind {
  return value === "image" || value === "video" || value === "audio";
}

/** 按扩展名兜底推断媒体种类；未知扩展名返回 `null`，调用方按 image 处理。 */
function inferKindFromPath(path: string | null): ProjectMediaKind | null {
  if (!path) return null;
  const ext = extname(path).toLowerCase();
  if (LOCAL_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (LOCAL_VIDEO_EXTENSIONS.has(ext)) return "video";
  if (LOCAL_AUDIO_EXTENSIONS.has(ext)) return "audio";
  return null;
}
