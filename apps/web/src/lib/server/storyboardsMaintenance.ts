import {
  type MarkArtLandDb,
  mediaCandidates,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@markartland/db";
import type { StoryboardBlocking, VideoDesc } from "@markartland/shared";
import { canonicalizeStoryboardReferences, newId } from "@markartland/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { selectMediaCandidate } from "./mediaCandidates";

/**
 * A whole line that is nothing but the delivery-only label run
 * (`@图1 为背包版角色 @图2 为夜景版场景,`, or its self-corrupted form
 * `@图1 为@图1角色 ...`). The label always closes each group with an asset-type
 * word, so a line built only of such groups is the leaked label — body lines
 * use `@图N 从/内/…`, never `@图N 为…类型`.
 */
const LEGACY_STORYBOARD_LABEL_LINE_RE =
  /^(?:@图\d+\s*为[^\n]*?(?:角色|场景|道具|片段|音频)[ \t，,]*)+$/;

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
  blocking?: StoryboardBlocking;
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
    // This is the agent/extraction write path, never the standard authoring
    // service — reset so a prior successful authoring doesn't linger as a
    // stale "authored" status once the agent overwrites the row's own draft.
    promptStatus: "unauthored" as const,
    videoDesc: input.videoDesc,
    ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
    ...(input.relatedAssetIds ? { relatedAssetIds: input.relatedAssetIds } : {}),
    subtitle: input.subtitle,
    updatedAt: input.timestamp,
  };

  if (existing) {
    db.update(storyboards)
      .set(values)
      .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, id)))
      .run();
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
  canonicalizedReferences: number;
} {
  const rows = db.select().from(storyboards).all();
  let repairedPrompts = 0;
  for (const row of rows) {
    if (row.visualPrompt !== "[object Object]") continue;
    const repaired = promptFromVideoDesc(row.videoDesc as Partial<VideoDesc>);
    if (!repaired) continue;
    db.update(storyboards)
      .set({ visualPrompt: repaired, promptStatus: "unauthored", updatedAt: row.updatedAt })
      .where(and(eq(storyboards.projectId, row.projectId), eq(storyboards.id, row.id)))
      .run();
    row.visualPrompt = repaired;
    repairedPrompts += 1;
  }

  // Legacy prompts stored delivery-only `@图N` positional tokens (and the
  // self-corrupted `@图1 为@图1角色` label). Rewrite them into the canonical
  // `@[asset:ID]` owner so the prompt cell highlights/links them like every
  // other surface. Deterministic per row from its ordered storyboard_assets;
  // rows without links are left for regeneration.
  let canonicalizedReferences = 0;
  for (const row of rows) {
    const prompt = row.visualPrompt;
    if (typeof prompt !== "string" || !prompt.includes("@图") || prompt.includes("@[asset:")) {
      continue;
    }
    const links = db
      .select({ assetId: storyboardAssets.assetId })
      .from(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, row.projectId),
          eq(storyboardAssets.storyboardId, row.id),
        ),
      )
      .orderBy(asc(storyboardAssets.order))
      .all();
    if (links.length === 0) continue;
    const aliases = links.map((link, index) => ({
      token: `@图${index + 1}`,
      assetId: link.assetId,
      names: [] as string[],
    }));
    const stripped = prompt
      .split("\n")
      .filter((line) => !LEGACY_STORYBOARD_LABEL_LINE_RE.test(line.trim()))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const migrated = canonicalizeStoryboardReferences(stripped, aliases);
    if (migrated === prompt) continue;
    db.update(storyboards)
      .set({ visualPrompt: migrated, updatedAt: row.updatedAt })
      .where(and(eq(storyboards.projectId, row.projectId), eq(storyboards.id, row.id)))
      .run();
    row.visualPrompt = migrated;
    canonicalizedReferences += 1;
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
    return { repairedPrompts, removedDuplicates: 0, canonicalizedReferences };
  }

  // The legacy video_tracks.storyboardId is a plain pointer (no FK). Repoint it
  // onto the surviving row for the slot so it never dangles after the delete —
  // a dangling pointer crashes the next startup's legacy join backfill.
  for (const { from, to } of repoints) {
    db.update(videoTracks)
      .set({ storyboardId: to })
      .where(eq(videoTracks.storyboardId, from))
      .run();
    reparentStoryboardMediaCandidates(db, from, to);
  }

  db.delete(storyboardAssets).where(inArray(storyboardAssets.storyboardId, duplicateIds)).run();
  db.delete(videoTrackStoryboards)
    .where(inArray(videoTrackStoryboards.storyboardId, duplicateIds))
    .run();
  db.delete(videoTrackReferences).where(inArray(videoTrackReferences.sourceId, duplicateIds)).run();
  db.delete(storyboards).where(inArray(storyboards.id, duplicateIds)).run();

  return { repairedPrompts, removedDuplicates: duplicateIds.length, canonicalizedReferences };
}

/**
 * `media_candidates.target_id` is a soft reference. Legacy duplicate repair
 * used to delete its storyboard target without moving that reference, leaving
 * a perfectly valid file invisible to every current storyboard query.
 *
 * This mutation is idempotent: a second run sees no duplicate source IDs. If
 * two legacy rows both had a selected candidate for the same media kind, retain
 * the latest explicit selection and make the surviving storyboard mirror it.
 */
function reparentStoryboardMediaCandidates(db: MarkArtLandDb, from: string, to: string): void {
  const sourceCandidates = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.targetKind, "storyboard"), eq(mediaCandidates.targetId, from)))
    .all();
  const [firstCandidate] = sourceCandidates;
  if (!firstCandidate) return;

  const projectId = firstCandidate.projectId;
  db.update(mediaCandidates)
    .set({ targetId: to })
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, from),
      ),
    )
    .run();

  const candidates = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, to),
      ),
    )
    .all();
  for (const mediaKind of ["image", "audio"] as const) {
    const selected = candidates
      .filter(
        (candidate) =>
          candidate.mediaKind === mediaKind && candidate.selected && candidate.filePath,
      )
      .sort(
        (a, b) =>
          (b.selectedAt ?? b.createdAt) - (a.selectedAt ?? a.createdAt) ||
          b.createdAt - a.createdAt,
      )[0];
    if (!selected?.filePath) continue;

    // Legacy duplicate repair is not an authorization to preserve a selected
    // visual candidate on a different storyboard. Re-parent the candidate,
    // clear the old selection, then let the normal selection command enforce
    // the visual gate (legacy rows may still be explicitly selected there).
    if (mediaKind === "image") {
      db.update(mediaCandidates)
        .set({ selected: false, selectedAt: null })
        .where(
          and(
            eq(mediaCandidates.projectId, projectId),
            eq(mediaCandidates.targetKind, "storyboard"),
            eq(mediaCandidates.targetId, to),
            eq(mediaCandidates.mediaKind, "image"),
          ),
        )
        .run();
      const selection = selectMediaCandidate(db, {
        projectId,
        candidateId: selected.id,
        expectedSelectedCandidateId: null,
      });
      if (!("candidate" in selection)) continue;
      db.update(storyboards)
        .set({
          imagePath: selected.filePath,
          needsImageGeneration: false,
          updatedAt: selected.selectedAt ?? selected.createdAt,
        })
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, to)))
        .run();
      continue;
    }

    db.update(mediaCandidates)
      .set({ selected: false })
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "storyboard"),
          eq(mediaCandidates.targetId, to),
          eq(mediaCandidates.mediaKind, mediaKind),
        ),
      )
      .run();
    db.update(mediaCandidates)
      .set({ selected: true, selectedAt: selected.selectedAt ?? selected.createdAt })
      .where(eq(mediaCandidates.id, selected.id))
      .run();

    db.update(storyboards)
      .set({ audioPath: selected.filePath, updatedAt: selected.selectedAt ?? selected.createdAt })
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, to)))
      .run();
  }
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
