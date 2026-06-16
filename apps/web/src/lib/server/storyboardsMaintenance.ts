import {
  type MarkArtLandDb,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { VideoDesc } from "@markartland/shared";
import { newId } from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";

type StoryboardRow = typeof storyboards.$inferSelect;
let repairedThisProcess = false;

export interface StoryboardSlotInput {
  id?: string;
  projectId: string;
  scriptEpisodeId: string;
  episode: number;
  sceneNo: number;
  order: number;
  durationSec: number;
  trackId: string | null;
  visualPrompt: string;
  videoDesc: Partial<VideoDesc>;
  relatedAssetIds?: string[];
  subtitle: string;
  timestamp: number;
}

export function upsertStoryboardRowBySlot(
  db: MarkArtLandDb,
  input: StoryboardSlotInput,
): { id: string; created: boolean } {
  const explicit = input.id
    ? db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.id, input.id), eq(storyboards.projectId, input.projectId)))
        .get()
    : undefined;
  const existing =
    explicit ??
    db
      .select()
      .from(storyboards)
      .where(
        and(
          eq(storyboards.projectId, input.projectId),
          eq(storyboards.scriptEpisodeId, input.scriptEpisodeId),
          eq(storyboards.sceneNo, input.sceneNo),
          eq(storyboards.order, input.order),
        ),
      )
      .get();

  const id = existing?.id ?? input.id ?? newId("sb");
  const values = {
    projectId: input.projectId,
    scriptEpisodeId: input.scriptEpisodeId,
    episode: input.episode,
    sceneNo: input.sceneNo,
    order: input.order,
    durationSec: input.durationSec,
    trackId: input.trackId,
    visualPrompt: input.visualPrompt,
    videoDesc: input.videoDesc,
    ...(input.relatedAssetIds ? { relatedAssetIds: input.relatedAssetIds } : {}),
    subtitle: input.subtitle,
    updatedAt: input.timestamp,
  };

  if (existing) {
    db.update(storyboards).set(values).where(eq(storyboards.id, id)).run();
    return { id, created: false };
  }

  db.insert(storyboards)
    .values({
      id,
      ...values,
      createdAt: input.timestamp,
    })
    .run();
  return { id, created: true };
}

export function repairStoryboardRows(db: MarkArtLandDb): {
  repairedPrompts: number;
  removedDuplicates: number;
} {
  const rows = db.select().from(storyboards).all();
  let repairedPrompts = 0;
  for (const row of rows) {
    if (row.visualPrompt !== "[object Object]") continue;
    const repaired = promptFromVideoDesc(row.videoDesc as Partial<VideoDesc>);
    if (!repaired) continue;
    db.update(storyboards)
      .set({ visualPrompt: repaired, updatedAt: row.updatedAt })
      .where(eq(storyboards.id, row.id))
      .run();
    row.visualPrompt = repaired;
    repairedPrompts += 1;
  }

  const bySlot = new Map<string, StoryboardRow[]>();
  for (const row of rows) {
    const key = [
      row.projectId,
      row.scriptEpisodeId ?? `episode:${row.episode}`,
      row.sceneNo,
      row.order,
    ].join(":");
    bySlot.set(key, [...(bySlot.get(key) ?? []), row]);
  }

  const duplicateIds: string[] = [];
  const repoints: { from: string; to: string }[] = [];
  for (const group of bySlot.values()) {
    if (group.length < 2) continue;
    const keep = [...group].sort(compareStoryboardKeepPriority)[0];
    for (const row of group) {
      if (row.id === keep?.id) continue;
      duplicateIds.push(row.id);
      if (keep) repoints.push({ from: row.id, to: keep.id });
    }
  }
  if (duplicateIds.length === 0) {
    return { repairedPrompts, removedDuplicates: 0 };
  }

  // The legacy video_tracks.storyboardId is a plain pointer (no FK). Repoint it
  // onto the surviving row for the slot so it never dangles after the delete —
  // a dangling pointer crashes the next startup's legacy join backfill.
  for (const { from, to } of repoints) {
    db.update(videoTracks)
      .set({ storyboardId: to })
      .where(eq(videoTracks.storyboardId, from))
      .run();
  }

  db.delete(storyboardAssets).where(inArray(storyboardAssets.storyboardId, duplicateIds)).run();
  db.delete(videoTrackStoryboards)
    .where(inArray(videoTrackStoryboards.storyboardId, duplicateIds))
    .run();
  db.delete(videoTrackReferences).where(inArray(videoTrackReferences.sourceId, duplicateIds)).run();
  db.delete(storyboards).where(inArray(storyboards.id, duplicateIds)).run();

  return { repairedPrompts, removedDuplicates: duplicateIds.length };
}

export function ensureStoryboardRowsRepaired(db: MarkArtLandDb): void {
  if (repairedThisProcess) return;
  repairStoryboardRows(db);
  repairedThisProcess = true;
}

function promptFromVideoDesc(videoDesc: Partial<VideoDesc>): string {
  return (
    stringValue(videoDesc.visual) ||
    stringValue(videoDesc.characterAction) ||
    stringValue(videoDesc.scene)
  );
}

function compareStoryboardKeepPriority(a: StoryboardRow, b: StoryboardRow): number {
  const generatedA = a.imagePath ? 1 : 0;
  const generatedB = b.imagePath ? 1 : 0;
  if (generatedA !== generatedB) return generatedB - generatedA;
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  return b.updatedAt - a.updatedAt;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
