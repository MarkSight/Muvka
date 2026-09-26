/**
 * 评审批注（`reviewAnnotations`）的命令与查询口：列表、新建、改状态。
 *
 * 数据通道：`review-annotations` 路由 → 本模块 → `reviewAnnotations`；目标校验查 `storyboards`
 * 与 `videoTracks`，只确认目标属于本项目，不改目标行。
 * 边界：批注只有 `open` / `resolved` 两态；`snapshotVersion` 只按调用方给的值原样记录，
 * 本模块不校验它对应哪个版本，也不因目标内容变化而失效。
 * 隔离：所有语句都带 `context.projectId`；其他项目的批注按不存在处理（`not_found`），目标不
 * 属于本项目用 `invalid_relation`。
 * 幂等：`setReviewAnnotationStatus` 对同状态重复调用返回 `reused`，不更新时间戳。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * `reviewAnnotations` 的命令与查询 owner，注释里不得出现调用形态的表写入。
 */

import { type MarkArtLandDb, reviewAnnotations, storyboards, videoTracks } from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

/** 批注挂载的目标类型；决定 `targetId` 指向故事板还是视频轨。 */
export const REVIEW_ANNOTATION_TARGET_KINDS = ["storyboard", "video_track"] as const;
/** 批注状态：`open` 待处理，`resolved` 已解决。 */
export const REVIEW_ANNOTATION_STATUSES = ["open", "resolved"] as const;
/** 批注正文长度上限（字符数），路由层的 zod 校验共用这个值。 */
export const REVIEW_ANNOTATION_BODY_MAX_LENGTH = 10_000;

export type ReviewAnnotationTargetKind = (typeof REVIEW_ANNOTATION_TARGET_KINDS)[number];
export type ReviewAnnotationStatus = (typeof REVIEW_ANNOTATION_STATUSES)[number];

/** 只用到读与两个写方法，方便在测试里注入受限的数据库口。 */
type AnnotationDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;

/** 列表过滤条件；`targetKind` 与 `targetId` 必须同时给或同时不给。 */
export interface ReviewAnnotationFilter {
  targetKind?: ReviewAnnotationTargetKind;
  targetId?: string;
  status?: ReviewAnnotationStatus;
}

/** 新建批注的入参；`snapshotVersion` 是目标当时的版本号，供前端对照，null 表示没记录。 */
export interface CreateReviewAnnotationInput {
  targetKind: ReviewAnnotationTargetKind;
  targetId: string;
  body: string;
  snapshotVersion?: number | null;
}

/** 归一化项目 id：空白串等于没有项目。 */
function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/** 运行期入参可能来自 query 或手写调用，取值域必须显式判一次。 */
function isTargetKind(value: unknown): value is ReviewAnnotationTargetKind {
  return REVIEW_ANNOTATION_TARGET_KINDS.includes(value as ReviewAnnotationTargetKind);
}

/** 同上，状态取值域校验。 */
function isStatus(value: unknown): value is ReviewAnnotationStatus {
  return REVIEW_ANNOTATION_STATUSES.includes(value as ReviewAnnotationStatus);
}

/** 目标是否属于本项目；`targetKind` 已在调用处校验过，这里只按类型选表。 */
function targetExists(
  db: AnnotationDb,
  projectId: string,
  targetKind: ReviewAnnotationTargetKind,
  targetId: string,
) {
  const table = targetKind === "storyboard" ? storyboards : videoTracks;
  return Boolean(
    db
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.projectId, projectId), eq(table.id, targetId)))
      .get(),
  );
}

/**
 * 列出一个项目的批注，按新到旧排序。
 *
 * 前置：`targetKind` 与 `targetId` 要么都给要么都不给 —— 只给 `targetId` 无法判断该查哪张表。
 * 给了目标时先确认目标属于本项目，否则 `invalid_relation`；这样调用方不会拿到目标已被删掉的孤儿批注。
 * 排序用 `createdAt` 加 `id` 兜底，同一毫秒内的多条也有稳定顺序。
 */
export function listReviewAnnotations(
  db: AnnotationDb,
  context: OperationContext,
  filter: ReviewAnnotationFilter = {},
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (!filter || typeof filter !== "object") {
    return domainFailure("invalid_input", "filter must be an object");
  }
  if (filter.targetKind !== undefined && !isTargetKind(filter.targetKind)) {
    return domainFailure("invalid_input", "Unsupported annotation target kind");
  }
  if (filter.status !== undefined && !isStatus(filter.status)) {
    return domainFailure("invalid_input", "Unsupported annotation status");
  }
  if (
    filter.targetId !== undefined &&
    (typeof filter.targetId !== "string" || !filter.targetId.trim())
  ) {
    return domainFailure("invalid_input", "targetId must not be blank");
  }
  if ((filter.targetKind && !filter.targetId) || (!filter.targetKind && filter.targetId)) {
    return domainFailure("invalid_input", "targetKind and targetId must be provided together");
  }
  const targetId = filter.targetId?.trim();
  if (filter.targetKind && targetId && !targetExists(db, projectId, filter.targetKind, targetId)) {
    return domainFailure("invalid_relation", "Annotation target does not belong to project");
  }

  const predicates = [eq(reviewAnnotations.projectId, projectId)];
  if (filter.targetKind) predicates.push(eq(reviewAnnotations.targetKind, filter.targetKind));
  if (targetId) predicates.push(eq(reviewAnnotations.targetId, targetId));
  if (filter.status) predicates.push(eq(reviewAnnotations.status, filter.status));

  const rows = db
    .select()
    .from(reviewAnnotations)
    .where(and(...predicates))
    .orderBy(desc(reviewAnnotations.createdAt), desc(reviewAnnotations.id))
    .all();
  return domainSuccess(rows);
}

/**
 * 新建一条 `open` 批注。
 *
 * 前置：`targetId` 与 `body` trim 后都要非空，正文不得超过 10000 字符；`snapshotVersion` 给了就必须
 * 是非负整数，缺省记 null。目标必须属于本项目，否则 `invalid_relation`。
 * 副作用：`context.actor` 与 `context.source` 记在行上（谁、从哪提的批注）；成功返回
 * `review_annotations` 的项目变更。不做去重 —— 同一目标可以有内容相同的多条批注。
 */
export function createReviewAnnotation(
  db: AnnotationDb,
  context: OperationContext,
  input: CreateReviewAnnotationInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (!input || typeof input !== "object") {
    return domainFailure("invalid_input", "input must be an object");
  }
  if (typeof input.targetId !== "string" || typeof input.body !== "string") {
    return domainFailure("invalid_input", "targetId and body must be strings");
  }
  const targetId = input.targetId.trim();
  const body = input.body.trim();
  if (!isTargetKind(input.targetKind)) {
    return domainFailure("invalid_input", "Unsupported annotation target kind");
  }
  if (!targetId || !body || body.length > REVIEW_ANNOTATION_BODY_MAX_LENGTH) {
    return domainFailure(
      "invalid_input",
      "targetId and a body of at most 10000 characters are required",
    );
  }
  if (
    input.snapshotVersion !== undefined &&
    input.snapshotVersion !== null &&
    (!Number.isInteger(input.snapshotVersion) || input.snapshotVersion < 0)
  ) {
    return domainFailure("invalid_input", "snapshotVersion must be a non-negative integer");
  }
  if (!targetExists(db, projectId, input.targetKind, targetId)) {
    return domainFailure("invalid_relation", "Annotation target does not belong to project");
  }

  const timestamp = now();
  const row = {
    id: newId("ann"),
    projectId,
    targetKind: input.targetKind,
    targetId,
    body,
    status: "open" as const,
    actor: context.actor,
    source: context.source,
    snapshotVersion: input.snapshotVersion ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(reviewAnnotations).values(row).run();
  return domainSuccess(row, [projectChange("review_annotations", { projectId, objectId: row.id })]);
}

/**
 * 切换批注状态（`open` ↔ `resolved`）。
 *
 * 幂等：已经是目标状态时返回 `reused`，不写库也不动 `updatedAt`。
 * 前置：批注必须属于本项目（否则 `not_found`）；改状态前重新校验目标还在本项目，
 * 目标已被删掉的批注不能改状态（`invalid_relation`）。
 */
export function setReviewAnnotationStatus(
  db: AnnotationDb,
  context: OperationContext,
  annotationId: string,
  status: ReviewAnnotationStatus,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (typeof annotationId !== "string") {
    return domainFailure("invalid_input", "annotationId must be a string");
  }
  const id = annotationId.trim();
  if (!id) return domainFailure("invalid_input", "annotationId is required");
  if (!isStatus(status)) return domainFailure("invalid_input", "Unsupported annotation status");

  const current = db
    .select()
    .from(reviewAnnotations)
    .where(and(eq(reviewAnnotations.projectId, projectId), eq(reviewAnnotations.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Review annotation not found");
  if (
    !isTargetKind(current.targetKind) ||
    !targetExists(db, projectId, current.targetKind, current.targetId)
  ) {
    return domainFailure("invalid_relation", "Annotation target does not belong to project");
  }
  if (current.status === status) return domainSuccess(current, [], { reused: true });

  db.update(reviewAnnotations)
    .set({ status, updatedAt: now() })
    .where(and(eq(reviewAnnotations.projectId, projectId), eq(reviewAnnotations.id, id)))
    .run();
  const value = db
    .select()
    .from(reviewAnnotations)
    .where(and(eq(reviewAnnotations.projectId, projectId), eq(reviewAnnotations.id, id)))
    .get();
  if (!value)
    return domainFailure("operation_failed", "Review annotation disappeared after update");
  return domainSuccess(value, [projectChange("review_annotations", { projectId, objectId: id })]);
}
