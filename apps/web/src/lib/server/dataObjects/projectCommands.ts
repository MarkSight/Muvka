import { type MarkArtLandDb, projects, scriptWorkspaces } from "@markartland/db";
import { newId, now, pickEditableProjectPatch } from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import {
  moveProjectToTrash,
  previewProjectDeletion,
  purgeProject,
  restoreProject,
} from "../projectDeletion";
import { resolveCreatableScenario } from "../scenarios";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

const SCRIPT_KINDS = ["skeleton", "strategy"] as const;
type CreateInput = Partial<typeof projects.$inferInsert> & {
  userId: string;
  name: string;
  projectType: string;
};

export function listUserProjects(db: MarkArtLandDb, userId: string) {
  const rows = db.select().from(projects).where(eq(projects.userId, userId)).all();
  return {
    projects: rows.filter((row) => row.deletedAt === 0),
    trashedProjects: rows.filter((row) => row.deletedAt > 0),
  };
}

export function createProject(db: MarkArtLandDb, context: OperationContext, input: CreateInput) {
  if (!resolveCreatableScenario(db, input.projectType))
    return domainFailure("invalid_relation", "Project type is not creatable");
  const timestamp = now();
  const id = input.id ?? newId("prj");
  const row = {
    id,
    userId: input.userId,
    name: input.name,
    intro: input.intro ?? "",
    projectType: input.projectType,
    promoPurpose: input.promoPurpose ?? "ua_creative",
    artStyle: input.artStyle ?? "",
    directorStyleId: input.directorStyleId ?? null,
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
  db.transaction((tx) => {
    tx.insert(projects).values(row).run();
    for (const kind of SCRIPT_KINDS)
      tx.insert(scriptWorkspaces)
        .values({ id: newId("sws"), projectId: id, kind, updatedAt: timestamp })
        .run();
  });
  return domainSuccess(row, []);
}

export function updateProject(
  db: MarkArtLandDb,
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

function owned(db: MarkArtLandDb, userId: string, id: string) {
  return db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.userId, userId)))
    .get();
}
export function previewProjectRemoval(db: MarkArtLandDb, userId: string, id: string) {
  return owned(db, userId, id)
    ? domainSuccess(previewProjectDeletion(db, id), [])
    : domainFailure("not_found", "Project not found");
}
export function trashProject(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  userId: string,
  id: string,
  mediaKinds: ("image" | "video" | "audio")[] = [],
) {
  return owned(db, userId, id)
    ? domainSuccess(moveProjectToTrash(db, taskCenter, id, mediaKinds), [])
    : domainFailure("not_found", "Project not found");
}
export function restoreTrashedProject(db: MarkArtLandDb, userId: string, id: string) {
  return owned(db, userId, id)
    ? domainSuccess(restoreProject(db, id), [])
    : domainFailure("not_found", "Project not found");
}
export function purgeOwnedProject(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  userId: string,
  id: string,
  mediaKinds?: ("image" | "video" | "audio")[],
) {
  return owned(db, userId, id)
    ? domainSuccess(purgeProject(db, taskCenter, id, mediaKinds), [])
    : domainFailure("not_found", "Project not found");
}
