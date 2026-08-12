import {
  type MarkArtLandDb,
  reviewAnnotations,
  storyboards,
  videoTracks,
} from "@markartland/db";
import { newId, now, projectChange } from "@markartland/shared";
import { and, desc, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

export const REVIEW_ANNOTATION_TARGET_KINDS = ["storyboard", "video_track"] as const;
export const REVIEW_ANNOTATION_STATUSES = ["open", "resolved"] as const;
export const REVIEW_ANNOTATION_BODY_MAX_LENGTH = 10_000;

export type ReviewAnnotationTargetKind = (typeof REVIEW_ANNOTATION_TARGET_KINDS)[number];
export type ReviewAnnotationStatus = (typeof REVIEW_ANNOTATION_STATUSES)[number];

type AnnotationDb = Pick<MarkArtLandDb, "select" | "insert" | "update">;

export interface ReviewAnnotationFilter {
  targetKind?: ReviewAnnotationTargetKind;
  targetId?: string;
  status?: ReviewAnnotationStatus;
}

export interface CreateReviewAnnotationInput {
  targetKind: ReviewAnnotationTargetKind;
  targetId: string;
  body: string;
  snapshotVersion?: number | null;
}

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

function isTargetKind(value: unknown): value is ReviewAnnotationTargetKind {
  return REVIEW_ANNOTATION_TARGET_KINDS.includes(value as ReviewAnnotationTargetKind);
}

function isStatus(value: unknown): value is ReviewAnnotationStatus {
  return REVIEW_ANNOTATION_STATUSES.includes(value as ReviewAnnotationStatus);
}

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
  return domainSuccess(row, [
    projectChange("review_annotations", { projectId, objectId: row.id }),
  ]);
}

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
  return domainSuccess(value, [
    projectChange("review_annotations", { projectId, objectId: id }),
  ]);
}
