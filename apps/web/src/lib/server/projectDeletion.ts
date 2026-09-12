import { existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { extname, sep } from "node:path";
import {
  type MarkArtLandDb,
  agentContextPins,
  agentDecisionCandidates,
  agentSessions,
  assets,
  audioBindings,
  chapterEvents,
  chapters,
  characterBios,
  creativeMemory,
  derivedAssets,
  directorStyles,
  episodeOutlines,
  episodeProductionWorkspaces,
  episodeRevisionHeads,
  imageFlows,
  materializeForProvider,
  mediaCandidates,
  modelBindings,
  novelMemory,
  novels,
  productionWorkspaces,
  projects,
  promoBatchRuns,
  reviewAnnotations,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  settings,
  storyBible,
  storyboardAssets,
  storyboards,
  tasks,
  usageRecords,
  versionSnapshots,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
  worldbuilding,
} from "@markartland/db";
import { now } from "@markartland/shared";
import type { TaskCenter } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import {
  cancelProjectProductionRuns,
  purgeProjectProductionRuns,
} from "./dataObjects/productionRunCommands";
import { allowedMediaRoots } from "./storage";

export type ProjectMediaKind = "image" | "video" | "audio";
export type DeleteMode = "trash" | "purge";
type DbTransaction = Parameters<Parameters<MarkArtLandDb["transaction"]>[0]>[0];
type ProjectDeletionDb = MarkArtLandDb | DbTransaction;

export interface ProjectDeletionPreview {
  projectId: string;
  mode: DeleteMode;
  deletedAt: number;
  media: Record<ProjectMediaKind, { count: number; bytes: number; missingCount: number }>;
}

export interface ProjectPurgeResult {
  ok: true;
  releasedBytes: number;
  deletedFiles: number;
  failedFiles: { path: string; reason: string }[];
}

interface MediaRef {
  kind: ProjectMediaKind;
  path: string;
}

const LOCAL_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"]);
const LOCAL_VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov"]);
const LOCAL_AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".m4a", ".ogg"]);
const MEDIA_KINDS: ProjectMediaKind[] = ["image", "video", "audio"];

export function previewProjectDeletion(
  db: MarkArtLandDb,
  projectId: string,
): ProjectDeletionPreview {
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

export function moveProjectToTrash(
  db: MarkArtLandDb,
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

export function restoreProject(db: MarkArtLandDb, projectId: string): { ok: true } {
  db.update(projects)
    .set({ deletedAt: 0, purgeMediaKinds: [], updatedAt: now() })
    .where(eq(projects.id, projectId))
    .run();
  console.info("[project-deletion] restored", { projectId });
  return { ok: true };
}

export function purgeProject(
  db: MarkArtLandDb,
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

  taskCenter.cancelAll(projectId);
  db.transaction((tx) => {
    cancelProjectProductionRuns(tx, projectId);
    purgeProjectProductionRuns(tx, projectId);
    deleteProjectRows(tx, projectId);
  });

  const fileResult = deleteLocalFiles(db, [...refs.map((ref) => ref.path), ...auxiliaryRefs]);
  console.info("[project-deletion] purged", {
    projectId,
    mediaKinds,
    releasedBytes: fileResult.releasedBytes,
    deletedFiles: fileResult.deletedFiles,
    failedFiles: fileResult.failedFiles.length,
  });
  return { ok: true, ...fileResult };
}

export function collectProjectMediaRefs(db: MarkArtLandDb, projectId: string): MediaRef[] {
  const refs: MediaRef[] = [];
  for (const row of db.select().from(assets).where(eq(assets.projectId, projectId)).all()) {
    addRef(refs, "image", row.referenceImagePath);
    addRef(refs, "image", row.generatedImagePath);
    if (row.type === "clip") addRef(refs, "video", row.filePath);
    else if (row.type === "audio") addRef(refs, "audio", row.filePath);
    else addRef(refs, inferKindFromPath(row.filePath) ?? "image", row.filePath);
  }
  for (const row of db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all()) {
    addRef(refs, "image", row.referenceImagePath);
    addRef(refs, "image", row.generatedImagePath);
  }
  for (const row of db.select().from(imageFlows).where(eq(imageFlows.projectId, projectId)).all()) {
    for (const path of row.referenceImagePaths) addRef(refs, "image", path);
    addRef(refs, "image", row.resultImagePath);
  }
  for (const row of db
    .select()
    .from(storyboards)
    .where(eq(storyboards.projectId, projectId))
    .all()) {
    addRef(refs, "image", row.imagePath);
    addRef(refs, "audio", row.audioPath);
  }
  for (const row of db
    .select()
    .from(videoTracks)
    .where(eq(videoTracks.projectId, projectId))
    .all()) {
    addRef(refs, "image", row.storyboardImagePath);
    addRef(refs, "image", row.lastFrameImagePath);
  }
  for (const row of db
    .select()
    .from(videoCandidates)
    .where(eq(videoCandidates.projectId, projectId))
    .all()) {
    addRef(refs, "video", row.filePath);
  }
  for (const row of db
    .select()
    .from(mediaCandidates)
    .where(eq(mediaCandidates.projectId, projectId))
    .all()) {
    if (isMediaKind(row.mediaKind)) addRef(refs, row.mediaKind, row.filePath);
  }
  return dedupeRefs(refs);
}

function collectProjectAuxiliaryFileRefs(db: MarkArtLandDb, projectId: string): string[] {
  return [
    ...db
      .select()
      .from(agentSessions)
      .where(eq(agentSessions.projectId, projectId))
      .all()
      .flatMap((row) => row.chunks.map((chunk) => chunk.path)),
  ];
}

function deleteProjectRows(db: ProjectDeletionDb, projectId: string): void {
  db.delete(videoTrackReferences).where(eq(videoTrackReferences.projectId, projectId)).run();
  db.delete(videoTrackStoryboards).where(eq(videoTrackStoryboards.projectId, projectId)).run();
  db.delete(storyboardAssets).where(eq(storyboardAssets.projectId, projectId)).run();
  db.delete(scriptEpisodeAssets).where(eq(scriptEpisodeAssets.projectId, projectId)).run();
  db.delete(videoCandidates).where(eq(videoCandidates.projectId, projectId)).run();
  db.delete(mediaCandidates).where(eq(mediaCandidates.projectId, projectId)).run();
  db.delete(videoTracks).where(eq(videoTracks.projectId, projectId)).run();
  db.delete(storyboards).where(eq(storyboards.projectId, projectId)).run();
  db.delete(derivedAssets).where(eq(derivedAssets.projectId, projectId)).run();
  db.delete(assets).where(eq(assets.projectId, projectId)).run();
  db.delete(imageFlows).where(eq(imageFlows.projectId, projectId)).run();
  db.delete(audioBindings).where(eq(audioBindings.projectId, projectId)).run();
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
  db.delete(settings)
    .where(eq(settings.key, `agent.activeSession.${projectId}`))
    .run();
  db.delete(projects).where(eq(projects.id, projectId)).run();
}

function deleteLocalFiles(
  db: MarkArtLandDb,
  paths: string[],
): {
  releasedBytes: number;
  deletedFiles: number;
  failedFiles: { path: string; reason: string }[];
} {
  let releasedBytes = 0;
  let deletedFiles = 0;
  const failedFiles: { path: string; reason: string }[] = [];
  for (const path of uniqueStrings(paths)) {
    const inspected = inspectLocalFile(db, path);
    if (inspected.remote || !inspected.exists) continue;
    if (!inspected.safe || !inspected.fullPath) {
      failedFiles.push({ path, reason: "outside_data_root" });
      continue;
    }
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

function inspectLocalFile(
  db: MarkArtLandDb,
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

function normalizeMediaKinds(values: ProjectMediaKind[]): ProjectMediaKind[] {
  return MEDIA_KINDS.filter((kind) => values.includes(kind));
}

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

function emptySummary(): ProjectDeletionPreview["media"] {
  return {
    image: { count: 0, bytes: 0, missingCount: 0 },
    video: { count: 0, bytes: 0, missingCount: 0 },
    audio: { count: 0, bytes: 0, missingCount: 0 },
  };
}

function addRef(refs: MediaRef[], kind: ProjectMediaKind, path: string | null | undefined): void {
  if (path?.trim()) refs.push({ kind, path: path.trim() });
}

function dedupeRefs(refs: MediaRef[]): MediaRef[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = `${ref.kind}:${ref.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => value.trim()))];
}

function isMediaKind(value: string): value is ProjectMediaKind {
  return value === "image" || value === "video" || value === "audio";
}

function inferKindFromPath(path: string | null): ProjectMediaKind | null {
  if (!path) return null;
  const ext = extname(path).toLowerCase();
  if (LOCAL_IMAGE_EXTENSIONS.has(ext)) return "image";
  if (LOCAL_VIDEO_EXTENSIONS.has(ext)) return "video";
  if (LOCAL_AUDIO_EXTENSIONS.has(ext)) return "audio";
  return null;
}
