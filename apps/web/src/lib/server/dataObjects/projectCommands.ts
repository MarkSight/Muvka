/**
 * 项目行的命令与查询口：列表、创建、改名称/简介，以及回收站三态（预览、软删、恢复、清除）。
 *
 * 数据通道：`/api/projects` 系列路由 → 本模块 → `projects` 表；软删、恢复、清除的实际逻辑在
 * `projectDeletion.ts`（跨聚合事务与 Data Root 文件清理），本模块只做归属校验与转发。
 * 隔离：每个入口按「项目 id + userId」校验，别人的项目与不存在的项目都返回 `not_found`，
 * 不区分；列表只返回当前用户自己的行。
 * 不变量：创建项目与预建脚本工作区行在同一个事务里，不做「先建项目再补工作区」的两步写。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是 `projects` 的 command owner 之一（另一个是 `projectDeletion.ts`），注释里不得出现
 * 调用形态的表写入。
 */
import {
  type DbTransaction,
  type MuvkaDb,
  assets,
  projects,
  scriptWorkspaces,
  voiceProfiles,
} from "@muvka/db";
import { newId, now, pickEditableProjectPatch } from "@muvka/shared";
import type { TaskCenter } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import {
  moveProjectToTrash,
  previewProjectDeletion,
  purgeProject,
  restoreProject,
} from "../projectDeletion";
import { resolveCreatableScenario } from "../scenarios";
import { skeletonSourceLockError } from "../skeletonSourceLock";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

/** 建项目时预建的工作区种类；`clip_plan` 不在其中，首次保存时才生成。 */
const SCRIPT_KINDS = ["skeleton", "strategy"] as const;

/** 建项目入参：项目行的可选字段都可给，`userId`/`name`/`projectType` 必填。 */
type CreateInput = Partial<typeof projects.$inferInsert> & {
  userId: string;
  name: string;
  projectType: string;
};

/**
 * 列出一个用户的全部项目，按回收站状态分成两组。
 *
 * `deletedAt === 0` 是正常项目，`> 0` 是回收站项目（值即删除时间，单位 ms）。不做分页；
 * 只查该 `userId` 的行，调用方负责先确认登录。
 */
export function listUserProjects(db: MuvkaDb, userId: string) {
  const rows = db.select().from(projects).where(eq(projects.userId, userId)).all();
  return {
    projects: rows.filter((row) => row.deletedAt === 0),
    trashedProjects: rows.filter((row) => row.deletedAt > 0),
  };
}

/**
 * 建项目：项目类型可创建时，在一个事务里写项目行与两个预建工作区行。
 *
 * 失败语义：`resolveCreatableScenario` 判定项目类型不可创建 → `invalid_relation`。
 * 副作用：项目行用传入 id 或新生成的 `prj_*`；同时建好 `skeleton`、`strategy` 两个
 * `scriptWorkspaces` 行。`clip_plan` 工作区要等首次保存才建（读不到返回 null 而不是报错）。
 * `context` 当前没有参与判定，保留它是为了让命令签名一致；用户归属由入参 `userId` 决定，
 * 路由已在鉴权时确定它。
 */
export function createProject(db: MuvkaDb, context: OperationContext, input: CreateInput) {
  if (!resolveCreatableScenario(db, input.projectType))
    return domainFailure("invalid_relation", "Project type is not creatable");
  const timestamp = now();
  const id = input.id ?? newId("prj");
  const row = buildProjectRow(id, input, timestamp);
  db.transaction((tx) => {
    tx.insert(projects).values(row).run();
    for (const kind of SCRIPT_KINDS)
      tx.insert(scriptWorkspaces)
        .values({ id: newId("sws"), projectId: id, kind, updatedAt: timestamp })
        .run();
  });
  return domainSuccess(row, []);
}

/** 项目行的字段默认值：`createProject` 与导入项目壳共用同一份，避免两处各写一遍。 */
function buildProjectRow(id: string, input: CreateInput, timestamp: number) {
  return {
    id,
    userId: input.userId,
    name: input.name,
    intro: input.intro ?? "",
    projectType: input.projectType,
    promoPurpose: input.promoPurpose ?? "ua_creative",
    artStyle: input.artStyle ?? "",
    directorStyleId: input.directorStyleId ?? null,
    narratorVoiceProfileId: input.narratorVoiceProfileId ?? null,
    genre: input.genre ?? "",
    episodeCount: input.episodeCount ?? 1,
    episodeDurationSec: input.episodeDurationSec ?? 60,
    videoRatio: input.videoRatio ?? "16:9",
    imageQuality: input.imageQuality ?? "standard",
    deletedAt: 0,
    purgeMediaKinds: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

/** 项目包导入 / 克隆的写入状态。 */
export type ProjectImportState = "importing" | "ready" | "failed";

/**
 * 建导入项目壳：`importState = "importing"`，字段默认值与 `createProject` 同源。
 *
 * 不预建 `skeleton` / `strategy` 工作区：`script_workspaces` 有 `(projectId, kind)` 唯一索引，
 * 预建会与包内的工作区行冲突；工作区行由导入写入器随包还原。壳在导入完成前对用户不可见（状态 `importing`），
 * 场景类型不在这里校验——项目类型随包里的项目行还原。
 * `context` 当前没有参与判定，保留它是为了与 `createProject` 的命令签名一致。
 */
export function createImportShellProject(
  db: MuvkaDb,
  context: OperationContext,
  input: { name: string; ownerUserId: string },
) {
  const row = {
    ...buildProjectRow(
      newId("prj"),
      {
        userId: input.ownerUserId,
        name: input.name,
        projectType: "comic_drama",
      },
      now(),
    ),
    importState: "importing" as const,
  };
  db.insert(projects).values(row).run();
  return row;
}

/**
 * 切换项目的导入状态；接受事务句柄，导入写入事务里与业务行同提交（`ready`）。
 * 不校验归属：调用方是导入编排，项目壳由它刚建出；不存在的项目是空操作。
 */
export function markProjectImportState(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  state: ProjectImportState,
): void {
  db.update(projects).set({ importState: state }).where(eq(projects.id, projectId)).run();
}

/** 导入写入器可覆盖项目壳的字段：不含归属与回收站、导入状态（那些归壳自己）。 */
export type ImportedProjectFields = Partial<
  Omit<
    typeof projects.$inferInsert,
    "id" | "userId" | "deletedAt" | "purgeMediaKinds" | "importState"
  >
>;

/**
 * 把包内项目行的创作字段还原到导入项目壳（场景、画风、画幅、分集规模等）。
 * 调用方是导入写入器，在导入写入事务里与业务行同提交；`projects` 行的写入口收口在本命令 owner。
 */
export function applyImportedProjectFields(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  fields: ImportedProjectFields,
): void {
  if (Object.keys(fields).length === 0) return;
  db.update(projects).set(fields).where(eq(projects.id, projectId)).run();
}

/**
 * 改项目的名称与简介；只能改自己的、未在回收站的项目。
 *
 * 补丁先经 `pickEditableProjectPatch` 过滤，只认 `name`、`intro` 两个字符串；其余键一律忽略。
 * 归属或状态不符 → `not_found`；补丁与当前值全等时返回当前行（`reused: true`）不写库。
 * 副作用：写 `projects` 行并更新 `updatedAt`，成功后回读返回落定的行。
 */
export function updateProject(
  db: MuvkaDb,
  context: OperationContext,
  userId: string,
  id: string,
  patch: Record<string, unknown>,
) {
  const current = db
    .select()
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.userId, userId), eq(projects.deletedAt, 0)))
    .get();
  if (!current) return domainFailure("not_found", "Project not found");
  // 项目行整体进入骨架来源 hash（见 skeletonGeneration.sourceIdentity），生成期间锁改名/简介。
  const skeletonLock = skeletonSourceLockError(db, id);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; project is locked");
  const values = pickEditableProjectPatch(patch);
  if (
    Object.entries(values).every(([key, value]) => current[key as keyof typeof current] === value)
  )
    return domainSuccess(current, [], { reused: true });
  db.update(projects)
    .set({ ...values, updatedAt: now() })
    .where(eq(projects.id, id))
    .run();
  const value = db.select().from(projects).where(eq(projects.id, id)).get();
  return value
    ? domainSuccess(value, [])
    : domainFailure("operation_failed", "Project disappeared after update");
}

/**
 * 设置 / 清空项目旁白音色（D-407）。`voiceProfileId` 为 null 表示清空。
 *
 * 只能改自己的、未在回收站的项目；骨架生成期间同 {@link updateProject} 一样被锁。指向的 profile 必须属于本项目
 * （否则 `not_found`）、已 `ready`（否则 `voice_profile_not_ready`），且不能同时绑给任何角色
 * （`voice_profile_in_use`，跨表约束只能在命令层校验）。与现值相同时 `reused: true` 不写库。
 */
export function setProjectNarratorVoice(
  db: MuvkaDb,
  userId: string,
  id: string,
  voiceProfileId: string | null,
) {
  const current = db
    .select()
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.userId, userId), eq(projects.deletedAt, 0)))
    .get();
  if (!current) return domainFailure("not_found", "Project not found");
  const skeletonLock = skeletonSourceLockError(db, id);
  if (skeletonLock)
    return domainFailure(skeletonLock, "Skeleton generation is running; project is locked");
  if (voiceProfileId !== null) {
    const profile = db
      .select({ state: voiceProfiles.state })
      .from(voiceProfiles)
      .where(and(eq(voiceProfiles.projectId, id), eq(voiceProfiles.id, voiceProfileId)))
      .get();
    if (!profile) return domainFailure("not_found", "Voice profile not found");
    if (profile.state !== "ready")
      return domainFailure(
        "invalid_transition",
        "voice_profile_not_ready: only a ready voice can narrate",
      );
    const holder = db
      .select({ id: assets.id })
      .from(assets)
      .where(and(eq(assets.projectId, id), eq(assets.voiceProfileId, voiceProfileId)))
      .get();
    if (holder)
      return domainFailure(
        "already_exists",
        "voice_profile_in_use: this voice already belongs to a character",
      );
  }
  if (current.narratorVoiceProfileId === voiceProfileId)
    return domainSuccess(current, [], { reused: true });
  db.update(projects)
    .set({ narratorVoiceProfileId: voiceProfileId, updatedAt: now() })
    .where(eq(projects.id, id))
    .run();
  return domainSuccess({ ...current, narratorVoiceProfileId: voiceProfileId }, []);
}

/**
 * 归属校验：项目存在且属于该用户。
 *
 * 刻意不过滤 `deletedAt`——恢复与清除必须能操作回收站里的项目；调用方各自再判断状态。
 * 只取 id 列，存在即返回行。
 */
function owned(db: MuvkaDb, userId: string, id: string) {
  return db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.userId, userId)))
    .get();
}

/**
 * 预览删除影响：统计引用的媒体数量、占用字节与缺失文件数。
 *
 * 只读；项目不存在或不属于该用户 → `not_found`。统计口径见 `projectDeletion.ts`。
 */
export function previewProjectRemoval(db: MuvkaDb, userId: string, id: string) {
  return owned(db, userId, id)
    ? domainSuccess(previewProjectDeletion(db, id), [])
    : domainFailure("not_found", "Project not found");
}

/**
 * 把项目移进回收站（软删），并在提交后取消它的任务。
 *
 * `mediaKinds` 记录的是「以后彻底清除时要删哪几类媒体文件」，缺省空数组表示将来不删文件；
 * 本次调用不删任何文件。项目不存在或不属于该用户 → `not_found`；已在回收站时重复调用不做改动。
 * 返回删除后的预览。
 */
export function trashProject(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  userId: string,
  id: string,
  mediaKinds: ("image" | "video" | "audio")[] = [],
) {
  return owned(db, userId, id)
    ? domainSuccess(moveProjectToTrash(db, taskCenter, id, mediaKinds), [])
    : domainFailure("not_found", "Project not found");
}

/**
 * 从回收站恢复项目：清掉 `deletedAt` 与记录的 `purgeMediaKinds`。
 *
 * 已删除的媒体文件不恢复。项目不存在或不属于该用户 → `not_found`；重复恢复是空操作。
 */
export function restoreTrashedProject(db: MuvkaDb, userId: string, id: string) {
  return owned(db, userId, id)
    ? domainSuccess(restoreProject(db, id), [])
    : domainFailure("not_found", "Project not found");
}

/**
 * 彻底清除项目：先取消任务，再清数据库行与选中的本地媒体文件。
 *
 * `mediaKinds` 缺省时用软删时记录的那份；两者都为空表示只清数据库、不删文件。文件删除失败不回滚
 * 已删的行，结果里带失败清单。重复调用是空操作且仍返回成功。
 * 项目不存在或不属于该用户 → `not_found`。
 */
export function purgeOwnedProject(
  db: MuvkaDb,
  taskCenter: TaskCenter,
  userId: string,
  id: string,
  mediaKinds?: ("image" | "video" | "audio")[],
) {
  return owned(db, userId, id)
    ? domainSuccess(purgeProject(db, taskCenter, id, mediaKinds), [])
    : domainFailure("not_found", "Project not found");
}
