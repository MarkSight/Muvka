import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getScenario } from "@/lib/scenarios/registry";
import {
  AgentSession,
  DEFAULT_BASE_PROMPT,
  DEFAULT_ROLE_PROMPT,
  FrozenPrompt,
  IdleManager,
  type ProjectStateAccess,
  ToolRegistry,
  buildAgentToolRegistry,
} from "@markartland/agent";
import {
  agentSessions,
  assets,
  chapterEvents,
  chapters,
  characterBios,
  creativeMemory,
  dataPath,
  derivedAssets,
  directorStyles,
  episodeOutlines,
  episodeProductionWorkspaces,
  genreStrategies,
  novelMemory,
  novels,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  settings,
  storyBible,
  storyboardAssets,
  storyboards,
  toDataRef,
  videoCandidates,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
  worldbuilding,
} from "@markartland/db";
import {
  type AssetMentionCatalogItem,
  ProductionWorkspaceKind,
  ScriptWorkspaceKind,
  type TaskType,
  newId,
  nextAvailableEpisode,
  normalizeScriptEpisodeInput,
  normalizeStoryboardInput,
  now,
  parseEpisodeNumber,
  parseTaggedOutputs,
  projectChange,
  projectChangeResult,
  resolveStoryboardAssetRefs,
} from "@markartland/shared";
import { and, asc, desc, eq, inArray, like } from "drizzle-orm";
import { type EpisodeCaptureRef, inferEpisodeCaptureRef } from "./agentCapture";
import { readAgentSettings } from "./agentSettings";
import {
  type AgentTranscriptMessage,
  type AgentTranscriptSnapshot,
  normalizeAgentTranscript,
  persistedAgentTranscript,
} from "./agentTranscript";
import { polishProjectAssetPrompt } from "./assetPrompt";
import { serverContext } from "./context";
import { defaultModelRefForTaskType } from "./defaultModels";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import {
  deleteAssetRows,
  deleteDerivedAssetRows,
  deleteStoryboardRows,
  deleteVideoTrackRows,
} from "./mediaMutations";
import {
  assertChapterWritingAllowed,
  deleteChapterEventsAndResequence,
  replaceChapterEventsForChapter,
  replaceProjectChapterEvents,
  selectChapterEventsInStoryOrder,
  selectProjectChaptersInStoryOrder,
  upsertChapterEventsInStoryOrder,
} from "./novelOrdering";
import { enqueueChapterWritingResult } from "./novelTasks";
import { strategyFallback, summarizeEpisodeRows } from "./projectStateContract";
import { skillSource } from "./skills";
import { parseStoryboardTableDoc } from "./storyboardTableParse";
import { upsertStoryboardRowBySlot } from "./storyboardsMaintenance";

/** One live session per conversation, kept for the whole process lifetime. */
const sessions = new Map<string, { session: AgentSession; idle: IdleManager }>();

type Db = ReturnType<typeof serverContext>["db"];
type ScriptEpisodeRow = typeof scriptEpisodes.$inferSelect;
type AgentSessionRow = typeof agentSessions.$inferSelect;

const activeAgentSessionKey = (projectId: string) => `agent.activeSession.${projectId}`;
const DEFAULT_CONVERSATION_TITLE = "新对话";

/** Resolve a script episode from { scriptEpisodeId | id | episode | name }. */
function resolveEpisode(
  db: Db,
  projectId: string,
  ref: Record<string, unknown> | undefined,
): ScriptEpisodeRow | undefined {
  const id = ref?.scriptEpisodeId ?? ref?.id;
  if (typeof id === "string" && id) {
    return db
      .select()
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, id)))
      .get();
  }
  const inferredEpisode =
    ref?.episode !== undefined
      ? Number(ref.episode)
      : typeof ref?.name === "string"
        ? parseEpisodeNumber(ref.name)
        : typeof ref?.content === "string"
          ? parseEpisodeNumber(ref.content)
          : null;
  if (inferredEpisode !== null && Number.isFinite(inferredEpisode)) {
    return db
      .select()
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, inferredEpisode)),
      )
      .get();
  }
  if (typeof ref?.name === "string" && ref.name) {
    return db
      .select()
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.name, ref.name)))
      .get();
  }
  return undefined;
}

/**
 * Pick the episode an auto-captured episode-scoped block (e.g. `<scriptPlan>`)
 * belongs to, refusing to guess when targeting is ambiguous.
 *
 * `ref` is the output of {@link inferEpisodeCaptureRef}: a tag/userText/surface
 * signal, or `{}` when none exists. Rules:
 *   - a signal that resolves → use it;
 *   - a signal that does NOT resolve (stale id, unknown EP number) → undefined,
 *     so we never silently redirect a misaddressed plan onto another episode;
 *   - no signal at all → default to the sole episode, else undefined.
 *
 * Returning undefined makes the caller skip the capture. That is safe: the
 * execution skills always also call `write_project_state` with an explicit
 * `scriptEpisodeId`, so the authoritative write still lands; only the
 * best-effort chat mirror is dropped, instead of corrupting the wrong EP.
 */
function resolveCaptureEpisode(
  db: Db,
  projectId: string,
  ref: EpisodeCaptureRef,
): ScriptEpisodeRow | undefined {
  const resolved = resolveEpisode(db, projectId, ref);
  if (resolved) return resolved;
  const hasSignal = ref.scriptEpisodeId !== undefined || ref.episode !== undefined;
  if (hasSignal) return undefined;
  const all = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.projectId, projectId)).all();
  return all.length === 1 ? all[0] : undefined;
}

/** Upsert one script episode, keyed by id, then episode number, then name. */
function upsertScriptEpisode(
  db: Db,
  projectId: string,
  data: Record<string, unknown>,
): ScriptEpisodeRow {
  const timestamp = now();
  const normalized = normalizeScriptEpisodeInput(data);
  const existing = resolveEpisode(db, projectId, { ...data, ...normalized });
  let id: string;
  if (existing) {
    id = existing.id;
    db.update(scriptEpisodes)
      .set({
        ...(normalized.name ? { name: normalized.name } : {}),
        ...(data.content !== undefined ? { content: normalized.content } : {}),
        ...(normalized.episode !== undefined ? { episode: normalized.episode } : {}),
        ...(normalized.structured ? { structured: normalized.structured } : {}),
        version: existing.version + 1,
        updatedAt: timestamp,
      })
      .where(eq(scriptEpisodes.id, id))
      .run();
  } else {
    id = newId("sep");
    const siblings = db
      .select({ episode: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(eq(scriptEpisodes.projectId, projectId))
      .all();
    const nextEpisode = nextAvailableEpisode(siblings.map((row) => row.episode));
    db.insert(scriptEpisodes)
      .values({
        id,
        projectId,
        episode: normalized.episode ?? nextEpisode,
        name: normalized.name,
        content: normalized.content,
        structured: normalized.structured ?? {},
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }
  const row = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!row) throw new Error("Failed to upsert script episode");
  return row;
}

/** Upsert a project-level planning workspace (skeleton | strategy). */
function upsertScriptWorkspace(db: Db, projectId: string, kind: string, content: string) {
  const timestamp = now();
  const current = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind)))
    .get();
  if (current) {
    db.update(scriptWorkspaces)
      .set({ content, version: current.version + 1, updatedAt: timestamp })
      .where(eq(scriptWorkspaces.id, current.id))
      .run();
    return projectChangeResult(
      [projectChange("script_workspace", { projectId, workspaceKind: kind })],
      { ok: true, kind, version: current.version + 1 },
    );
  }
  db.insert(scriptWorkspaces)
    .values({ id: newId("sws"), projectId, kind, content, updatedAt: timestamp })
    .run();
  return projectChangeResult(
    [projectChange("script_workspace", { projectId, workspaceKind: kind })],
    { ok: true, kind, version: 0 },
  );
}

/** Upsert one episode-scoped production workspace. */
function upsertEpisodeWorkspace(
  db: Db,
  projectId: string,
  scriptEpisodeId: string,
  kind: string,
  content: string,
  structured?: Record<string, unknown>,
) {
  const timestamp = now();
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        eq(episodeProductionWorkspaces.scriptEpisodeId, scriptEpisodeId),
        eq(episodeProductionWorkspaces.kind, kind),
      ),
    )
    .get();
  if (current) {
    db.update(episodeProductionWorkspaces)
      .set({
        content,
        ...(structured ? { structured } : {}),
        version: current.version + 1,
        updatedAt: timestamp,
      })
      .where(eq(episodeProductionWorkspaces.id, current.id))
      .run();
    return projectChangeResult(
      [
        projectChange("episode_workspace", {
          projectId,
          scriptEpisodeId,
          workspaceKind: kind,
        }),
      ],
      { ok: true, kind, scriptEpisodeId, version: current.version + 1 },
    );
  }
  db.insert(episodeProductionWorkspaces)
    .values({
      id: newId("epw"),
      projectId,
      scriptEpisodeId,
      kind,
      content,
      structured: structured ?? {},
      updatedAt: timestamp,
    })
    .run();
  return projectChangeResult(
    [
      projectChange("episode_workspace", {
        projectId,
        scriptEpisodeId,
        workspaceKind: kind,
      }),
    ],
    { ok: true, kind, scriptEpisodeId, version: 0 },
  );
}

interface AssetRef {
  assetId: string;
  assetKind: "asset" | "derived_asset";
}

function assetMentionCatalog(db: Db, projectId: string): AssetMentionCatalogItem[] {
  const base = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(base.map((row) => [row.id, row]));
  const derived = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  return [
    ...base.map((row) => ({
      assetId: row.id,
      assetKind: "asset" as const,
      name: row.name,
      type: row.type,
    })),
    ...derived.map((row) => ({
      assetId: row.id,
      assetKind: "derived_asset" as const,
      name: row.name,
      type: baseById.get(row.baseAssetId)?.type ?? "character",
    })),
  ];
}

function rowCarriesAssetRefs(row: Record<string, unknown>): boolean {
  if (
    row.assetRefs !== undefined ||
    row.assetIds !== undefined ||
    row.relatedAssetIds !== undefined ||
    row.associateAssetsIds !== undefined ||
    row.assets !== undefined
  ) {
    return true;
  }
  return [row.visualPrompt, row.prompt, row.videoDesc].some(
    (value) => typeof value === "string" && value.includes("@[asset:"),
  );
}

function validateAssetRefs(refs: AssetRef[], catalog: AssetMentionCatalogItem[]): string[] {
  return refs
    .filter(
      (ref) =>
        !catalog.some((item) => item.assetId === ref.assetId && item.assetKind === ref.assetKind),
    )
    .map((ref) => `${ref.assetKind}:${ref.assetId}`);
}

function toAssetRefs(value: unknown, defaultKind = "asset"): AssetRef[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry): AssetRef | null => {
      if (typeof entry === "string") {
        return { assetId: entry, assetKind: defaultKind as AssetRef["assetKind"] };
      }
      if (entry && typeof entry === "object" && typeof (entry as AssetRef).assetId === "string") {
        const kind = (entry as { assetKind?: string }).assetKind === "derived_asset";
        return {
          assetId: (entry as AssetRef).assetId,
          assetKind: kind ? "derived_asset" : "asset",
        };
      }
      return null;
    })
    .filter((ref): ref is AssetRef => ref !== null);
}

/** Replace a storyboard row's ordered asset references. */
function replaceStoryboardAssets(
  db: Db,
  projectId: string,
  storyboardId: string,
  refs: AssetRef[],
): void {
  db.delete(storyboardAssets).where(eq(storyboardAssets.storyboardId, storyboardId)).run();
  for (const [order, ref] of refs.entries()) {
    db.insert(storyboardAssets)
      .values({
        id: newId("sba"),
        projectId,
        storyboardId,
        assetId: ref.assetId,
        assetKind: ref.assetKind,
        order,
      })
      .onConflictDoNothing()
      .run();
  }
}

/**
 * Bridge the `storyboard_table` workspace doc (Markdown the agent authors) into
 * structured `storyboards` rows the production shot table renders. Without this
 * the agent "writes the storyboard" but the table reads empty — the doc and the
 * rows are two different representations and nothing connected them.
 *
 * Reuses the same normalize + asset-resolve + upsert pipeline as the
 * `<storyboardItem>` capture path. Returns null when the doc has no parseable
 * table, so the human-readable doc is left untouched and no rows are wiped.
 */
function syncStoryboardRowsFromTableDoc(
  db: Db,
  projectId: string,
  target: ScriptEpisodeRow,
  content: string,
  taskCenter?: Parameters<typeof deleteStoryboardRows>[3],
): { ok: true; scriptEpisodeId: string; storyboardIds: string[] } | null {
  const parsedRows = parseStoryboardTableDoc(content);
  if (parsedRows.length === 0) return null;

  const existingIds = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, target.id)))
    .all()
    .map((row) => row.id);
  deleteStoryboardRows(db, projectId, existingIds, taskCenter);

  const catalog = assetMentionCatalog(db, projectId);
  const timestamp = now();
  const storyboardIds: string[] = [];
  for (const [i, parsed] of parsedRows.entries()) {
    const rowData: Record<string, unknown> = {
      visualPrompt: parsed.visualPrompt,
      scene: parsed.scene,
      action: parsed.action,
      subtitle: parsed.subtitle,
      shotSize: parsed.shotSize,
      cameraMovement: parsed.cameraMovement,
      videoDesc: parsed.videoDesc,
      ...(parsed.durationSec !== undefined ? { durationSec: parsed.durationSec } : {}),
    };
    // Only declare asset refs when present, so a row without them doesn't get
    // its links cleared on every re-sync. IDs are authoritative; names are a
    // fallback resolved against the asset catalog.
    if (parsed.associateAssetsIds.length > 0)
      rowData.associateAssetsIds = parsed.associateAssetsIds;
    else if (parsed.associateAssetsNames.length > 0) rowData.assets = parsed.associateAssetsNames;

    const normalized = normalizeStoryboardInput(rowData, i);
    const shouldReplaceRefs = rowCarriesAssetRefs(rowData);
    const resolved = shouldReplaceRefs
      ? resolveStoryboardAssetRefs(rowData, catalog)
      : { refs: [], unresolved: [] };
    const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));
    const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
    if (invalid.length > 0) {
      console.warn(
        `[storyboardTable] Invalid storyboard asset reference(s): ${invalid.join(", ")}`,
      );
    }

    const { id } = upsertStoryboardRowBySlot(db, {
      projectId,
      scriptEpisodeId: target.id,
      episode: target.episode,
      sceneNo: normalized.sceneNo,
      order: normalized.order,
      durationSec: normalized.durationSec,
      trackId: normalized.trackId,
      visualPrompt: normalized.visualPrompt,
      videoDesc: normalized.videoDesc,
      relatedAssetIds: shouldReplaceRefs ? refs.map((r) => r.assetId) : undefined,
      subtitle: normalized.subtitle,
      timestamp,
    });
    if (shouldReplaceRefs) replaceStoryboardAssets(db, projectId, id, refs);
    storyboardIds.push(id);
  }
  return { ok: true, scriptEpisodeId: target.id, storyboardIds };
}

/** Replace a video track's ordered storyboard membership. */
function replaceTrackStoryboards(
  db: Db,
  projectId: string,
  videoTrackId: string,
  storyboardIds: string[],
): void {
  db.delete(videoTrackStoryboards)
    .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
    .run();
  for (const [order, storyboardId] of storyboardIds.entries()) {
    db.insert(videoTrackStoryboards)
      .values({ id: newId("vts"), projectId, videoTrackId, storyboardId, order })
      .onConflictDoNothing()
      .run();
  }
}

/** Replace a video track's ordered media references. */
function replaceTrackReferences(
  db: Db,
  projectId: string,
  videoTrackId: string,
  refs: { sourceKind: string; sourceId: string; role?: string }[],
): void {
  db.delete(videoTrackReferences).where(eq(videoTrackReferences.videoTrackId, videoTrackId)).run();
  for (const [order, ref] of refs.entries()) {
    db.insert(videoTrackReferences)
      .values({
        id: newId("vtr"),
        projectId,
        videoTrackId,
        sourceKind: ref.sourceKind,
        sourceId: ref.sourceId,
        role: ref.role ?? "reference_image",
        order,
      })
      .onConflictDoNothing()
      .run();
  }
}

function stateAction(action?: string): string {
  return action === "create" ||
    action === "update" ||
    action === "replace" ||
    action === "delete" ||
    action === "link" ||
    action === "unlink" ||
    action === "reorder"
    ? action
    : "upsert";
}

function idsFromData(data: Record<string, unknown>, keys = ["ids", "id"]): string[] {
  const ids = new Set<string>();
  for (const key of keys) {
    const value = data[key];
    if (typeof value === "string" && value) ids.add(value);
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string" && item) ids.add(item);
    }
  }
  return [...ids];
}

function rowsFromData(data: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const value = data[key];
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [data];
}

function wordCount(content: string): number {
  const compact = content.trim();
  if (!compact) return 0;
  const words = compact.match(/[\p{L}\p{N}]+/gu);
  return words?.length ?? compact.length;
}

function change(domain: Parameters<typeof projectChange>[0], projectId: string, extra = {}) {
  return projectChange(domain, { projectId, ...extra });
}

function deleteScriptEpisodeRows(db: Db, projectId: string, ids: string[]): number {
  if (ids.length === 0) return 0;
  db.delete(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, projectId),
        inArray(episodeProductionWorkspaces.scriptEpisodeId, ids),
      ),
    )
    .run();
  db.delete(scriptEpisodeAssets)
    .where(
      and(
        eq(scriptEpisodeAssets.projectId, projectId),
        inArray(scriptEpisodeAssets.scriptEpisodeId, ids),
      ),
    )
    .run();
  db.update(storyboards)
    .set({ scriptEpisodeId: null })
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.scriptEpisodeId, ids)))
    .run();
  db.update(videoTracks)
    .set({ scriptEpisodeId: null })
    .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.scriptEpisodeId, ids)))
    .run();
  db.delete(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, ids)))
    .run();
  return ids.length;
}

function deleteChapterRows(db: Db, projectId: string, ids: string[]): number {
  if (ids.length === 0) return 0;
  db.delete(chapterEvents)
    .where(and(eq(chapterEvents.projectId, projectId), inArray(chapterEvents.chapterId, ids)))
    .run();
  db.delete(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, ids)))
    .run();
  return ids.length;
}

/** Db-backed project state access — the agent's window onto structured state. */
function stateAccess(projectId: string): ProjectStateAccess {
  const { db, taskCenter } = serverContext();
  return {
    async read(kind, query) {
      switch (kind) {
        case "novels":
          return db.select().from(novels).where(eq(novels.projectId, projectId)).all();
        case "story_bible":
          return db.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
        case "novel_memory":
          return db.select().from(novelMemory).where(eq(novelMemory.projectId, projectId)).get();
        case "script_workspace": {
          const k = String(query?.kind ?? "skeleton");
          if (!ScriptWorkspaceKind.safeParse(k).success) {
            return {
              error:
                "script_workspace kind must be skeleton|strategy. Episode scripts are read via kind=script_episodes / script_episode.",
            };
          }
          const row = db
            .select()
            .from(scriptWorkspaces)
            .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, k)))
            .get();
          // An empty kind=strategy read is ambiguous: the adaptation strategy is
          // embedded in the skeleton, not a standalone workspace. Disambiguate so
          // the model never reports strategy "missing" while a skeleton exists.
          if (!row && k === "strategy") {
            const skeleton = db
              .select({ id: scriptWorkspaces.id })
              .from(scriptWorkspaces)
              .where(
                and(
                  eq(scriptWorkspaces.projectId, projectId),
                  eq(scriptWorkspaces.kind, "skeleton"),
                ),
              )
              .get();
            const fallback = strategyFallback(!!skeleton);
            if (fallback) return fallback;
          }
          return row;
        }
        case "script_episodes": {
          const ids = Array.isArray(query?.ids) ? (query?.ids as string[]) : null;
          if (ids && ids.length > 0) {
            return db
              .select()
              .from(scriptEpisodes)
              .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, ids)))
              .orderBy(asc(scriptEpisodes.episode))
              .all();
          }
          // Summary list — the heavy content blob is fetched per-episode to keep
          // context light, but we derive an explicit hasContent/contentChars so
          // "episode record exists" is never confused with "script is written"
          // (extractState is the asset lifecycle, unrelated to script content).
          const rows = db
            .select({
              id: scriptEpisodes.id,
              episode: scriptEpisodes.episode,
              name: scriptEpisodes.name,
              extractState: scriptEpisodes.extractState,
              version: scriptEpisodes.version,
              updatedAt: scriptEpisodes.updatedAt,
              content: scriptEpisodes.content,
            })
            .from(scriptEpisodes)
            .where(eq(scriptEpisodes.projectId, projectId))
            .orderBy(asc(scriptEpisodes.episode))
            .all();
          return summarizeEpisodeRows(rows);
        }
        case "script_episode": {
          const row = resolveEpisode(db, projectId, query);
          return (
            row ?? { error: "Script episode not found — pass { scriptEpisodeId | episode | name }" }
          );
        }
        case "production_workspace":
        case "episode_production_workspace": {
          const episode = resolveEpisode(db, projectId, query);
          if (!episode) {
            return {
              error:
                "Production workspaces are scoped to a script episode — pass { scriptEpisodeId } (or { episode }) in query.",
            };
          }
          const k = String(query?.kind ?? "shooting_plan");
          return db
            .select()
            .from(episodeProductionWorkspaces)
            .where(
              and(
                eq(episodeProductionWorkspaces.projectId, projectId),
                eq(episodeProductionWorkspaces.scriptEpisodeId, episode.id),
                eq(episodeProductionWorkspaces.kind, k),
              ),
            )
            .get();
        }
        case "script_episode_assets": {
          const episode = resolveEpisode(db, projectId, query);
          if (!episode) return { error: "Pass { scriptEpisodeId } to read episode assets" };
          return db
            .select()
            .from(scriptEpisodeAssets)
            .where(eq(scriptEpisodeAssets.scriptEpisodeId, episode.id))
            .all();
        }
        case "storyboard_assets": {
          const storyboardId = String(query?.storyboardId ?? "");
          if (!storyboardId) return { error: "Pass { storyboardId } to read storyboard assets" };
          return db
            .select()
            .from(storyboardAssets)
            .where(eq(storyboardAssets.storyboardId, storyboardId))
            .orderBy(asc(storyboardAssets.order))
            .all();
        }
        case "video_track_storyboards": {
          const videoTrackId = String(query?.videoTrackId ?? "");
          if (!videoTrackId) return { error: "Pass { videoTrackId } to read track storyboards" };
          return db
            .select()
            .from(videoTrackStoryboards)
            .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
            .orderBy(asc(videoTrackStoryboards.order))
            .all();
        }
        case "video_track_references": {
          const videoTrackId = String(query?.videoTrackId ?? "");
          if (!videoTrackId) return { error: "Pass { videoTrackId } to read track references" };
          return db
            .select()
            .from(videoTrackReferences)
            .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
            .orderBy(asc(videoTrackReferences.order))
            .all();
        }
        case "chapters":
          return selectProjectChaptersInStoryOrder(db, projectId);
        case "chapter_events":
          return selectChapterEventsInStoryOrder(db, projectId);
        case "character_bios":
          return db
            .select()
            .from(characterBios)
            .where(eq(characterBios.projectId, projectId))
            .all();
        case "worldbuilding":
          return db
            .select()
            .from(worldbuilding)
            .where(eq(worldbuilding.projectId, projectId))
            .all();
        case "episode_outlines":
          return db
            .select()
            .from(episodeOutlines)
            .where(eq(episodeOutlines.projectId, projectId))
            .all();
        case "assets":
          return db.select().from(assets).where(eq(assets.projectId, projectId)).all();
        case "derived_assets":
          return db
            .select()
            .from(derivedAssets)
            .where(eq(derivedAssets.projectId, projectId))
            .all();
        case "storyboards": {
          const episode = resolveEpisode(db, projectId, query);
          return db
            .select()
            .from(storyboards)
            .where(
              episode
                ? and(
                    eq(storyboards.projectId, projectId),
                    eq(storyboards.scriptEpisodeId, episode.id),
                  )
                : eq(storyboards.projectId, projectId),
            )
            .orderBy(asc(storyboards.order))
            .all();
        }
        case "video_tracks": {
          const episode = resolveEpisode(db, projectId, query);
          return db
            .select()
            .from(videoTracks)
            .where(
              episode
                ? and(
                    eq(videoTracks.projectId, projectId),
                    eq(videoTracks.scriptEpisodeId, episode.id),
                  )
                : eq(videoTracks.projectId, projectId),
            )
            .orderBy(asc(videoTracks.order))
            .all();
        }
        case "director_style":
          return db.select().from(directorStyles).all();
        case "genre_strategy":
          return db.select().from(genreStrategies).all();
        case "creative_memory":
          return db
            .select()
            .from(creativeMemory)
            .where(eq(creativeMemory.projectId, projectId))
            .all();
        case "tasks":
          return taskCenter.list(projectId);
        default:
          return { error: `Unknown state kind: ${kind}` };
      }
    },

    async write(kind, data, action) {
      const timestamp = now();
      const op = stateAction(action);
      switch (kind) {
        case "novels": {
          if (op === "delete") {
            const count = idsFromData(data).length;
            if (count > 0) {
              db.delete(novels)
                .where(and(eq(novels.projectId, projectId), inArray(novels.id, idsFromData(data))))
                .run();
            }
            return projectChangeResult([change("novels", projectId)], { ok: true, count });
          }
          const rows = rowsFromData(data, "novels");
          if (op === "replace") {
            db.delete(novels).where(eq(novels.projectId, projectId)).run();
          }
          const ids: string[] = [];
          for (const row of rows) {
            const id = typeof row.id === "string" ? row.id : newId("nov");
            const existing = db
              .select()
              .from(novels)
              .where(and(eq(novels.projectId, projectId), eq(novels.id, id)))
              .get();
            const values = {
              title: String(row.title ?? existing?.title ?? "Untitled Novel"),
              author: String(row.author ?? existing?.author ?? ""),
              sourcePath:
                row.sourcePath === null
                  ? null
                  : row.sourcePath !== undefined
                    ? String(row.sourcePath)
                    : (existing?.sourcePath ?? null),
              mode: String(row.mode ?? existing?.mode ?? "import"),
              idea: String(row.idea ?? existing?.idea ?? ""),
              styleId: String(row.styleId ?? existing?.styleId ?? ""),
              setup:
                row.setup && typeof row.setup === "object"
                  ? (row.setup as Record<string, unknown>)
                  : (existing?.setup ?? {}),
              status: String(row.status ?? existing?.status ?? "draft"),
            };
            if (existing) {
              db.update(novels).set(values).where(eq(novels.id, id)).run();
            } else {
              db.insert(novels)
                .values({ id, projectId, ...values, createdAt: timestamp })
                .run();
            }
            ids.push(id);
          }
          return projectChangeResult([change("novels", projectId)], { ok: true, novelIds: ids });
        }
        case "story_bible": {
          if (op === "delete") {
            db.delete(storyBible).where(eq(storyBible.projectId, projectId)).run();
            return projectChangeResult([change("story_bible", projectId)], { ok: true });
          }
          const existing = db
            .select()
            .from(storyBible)
            .where(eq(storyBible.projectId, projectId))
            .get();
          const novelId =
            typeof data.novelId === "string"
              ? data.novelId
              : (existing?.novelId ??
                db
                  .select({ id: novels.id })
                  .from(novels)
                  .where(eq(novels.projectId, projectId))
                  .get()?.id);
          if (!novelId)
            return { error: "story_bible requires novelId or an existing project novel" };
          const values = {
            novelId,
            structured:
              data.structured && typeof data.structured === "object"
                ? (data.structured as Record<string, unknown>)
                : op === "replace"
                  ? {}
                  : (existing?.structured ?? {}),
            content: String(data.content ?? (op === "replace" ? "" : (existing?.content ?? ""))),
            state: String(data.state ?? existing?.state ?? "idle"),
            errorReason:
              data.errorReason === null
                ? null
                : data.errorReason !== undefined
                  ? String(data.errorReason)
                  : (existing?.errorReason ?? null),
            version: (existing?.version ?? 0) + 1,
            updatedAt: timestamp,
          };
          if (existing) {
            db.update(storyBible).set(values).where(eq(storyBible.id, existing.id)).run();
          } else {
            db.insert(storyBible)
              .values({ id: newId("bib"), projectId, ...values })
              .run();
          }
          return projectChangeResult([change("story_bible", projectId)], { ok: true });
        }
        case "novel_memory": {
          if (op === "delete") {
            db.delete(novelMemory).where(eq(novelMemory.projectId, projectId)).run();
            return projectChangeResult([change("novel_memory", projectId)], { ok: true });
          }
          const existing = db
            .select()
            .from(novelMemory)
            .where(eq(novelMemory.projectId, projectId))
            .get();
          const novelId =
            typeof data.novelId === "string"
              ? data.novelId
              : (existing?.novelId ??
                db
                  .select({ id: novels.id })
                  .from(novels)
                  .where(eq(novels.projectId, projectId))
                  .get()?.id);
          if (!novelId)
            return { error: "novel_memory requires novelId or an existing project novel" };
          const values = {
            novelId,
            rollingSynopsis: String(
              data.rollingSynopsis ?? (op === "replace" ? "" : (existing?.rollingSynopsis ?? "")),
            ),
            keyFacts:
              data.keyFacts && typeof data.keyFacts === "object"
                ? (data.keyFacts as Record<string, unknown>)
                : op === "replace"
                  ? {}
                  : (existing?.keyFacts ?? {}),
            lastChapterIndex: Number(data.lastChapterIndex ?? existing?.lastChapterIndex ?? -1),
            tail: String(data.tail ?? (op === "replace" ? "" : (existing?.tail ?? ""))),
            version: (existing?.version ?? 0) + 1,
            updatedAt: timestamp,
          };
          if (existing) {
            db.update(novelMemory).set(values).where(eq(novelMemory.id, existing.id)).run();
          } else {
            db.insert(novelMemory)
              .values({ id: newId("nmem"), projectId, ...values })
              .run();
          }
          return projectChangeResult([change("novel_memory", projectId)], { ok: true });
        }
        case "script_workspace": {
          if (op === "delete") {
            const k = typeof data.kind === "string" ? data.kind : null;
            db.delete(scriptWorkspaces)
              .where(
                k
                  ? and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, k))
                  : eq(scriptWorkspaces.projectId, projectId),
              )
              .run();
            return projectChangeResult(
              [change("script_workspace", projectId, k ? { workspaceKind: k } : {})],
              { ok: true },
            );
          }
          const k = String(data.kind ?? "");
          if (!ScriptWorkspaceKind.safeParse(k).success) {
            return {
              error:
                "script_workspace kind must be skeleton|strategy. Write episode scripts via kind=script_episode.",
            };
          }
          const content = String(data.content ?? "");
          const parsed = parseTaggedOutputs(content);
          const captured: Record<string, unknown> = {};
          if (parsed.storySkeleton) {
            captured.skeleton = upsertScriptWorkspace(
              db,
              projectId,
              "skeleton",
              parsed.storySkeleton,
            );
          }
          if (parsed.adaptationStrategy) {
            captured.strategy = upsertScriptWorkspace(
              db,
              projectId,
              "strategy",
              parsed.adaptationStrategy,
            );
          }
          if (Object.keys(captured).length > 0) {
            return { ok: true, routed: captured };
          }
          return upsertScriptWorkspace(db, projectId, k, content);
        }
        case "production_workspace":
        case "episode_production_workspace": {
          if (op === "delete") {
            const episode = resolveEpisode(db, projectId, data);
            if (!episode)
              return { error: "Pass scriptEpisodeId or episode to delete production workspace" };
            const k = typeof data.kind === "string" ? data.kind : null;
            db.delete(episodeProductionWorkspaces)
              .where(
                k
                  ? and(
                      eq(episodeProductionWorkspaces.projectId, projectId),
                      eq(episodeProductionWorkspaces.scriptEpisodeId, episode.id),
                      eq(episodeProductionWorkspaces.kind, k),
                    )
                  : and(
                      eq(episodeProductionWorkspaces.projectId, projectId),
                      eq(episodeProductionWorkspaces.scriptEpisodeId, episode.id),
                    ),
              )
              .run();
            return projectChangeResult(
              [
                change("episode_workspace", projectId, {
                  scriptEpisodeId: episode.id,
                  ...(k ? { workspaceKind: k } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const k = String(data.kind ?? "");
          if (!ProductionWorkspaceKind.safeParse(k).success) {
            return { error: `Unknown production workspace kind: ${k}` };
          }
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) {
            return {
              error:
                "Production workspaces are scoped to a script episode — include scriptEpisodeId (or episode number) in the data.",
            };
          }
          const content = String(data.content ?? "");
          const workspaceResult = upsertEpisodeWorkspace(
            db,
            projectId,
            episode.id,
            k,
            content,
            data.structured && typeof data.structured === "object"
              ? (data.structured as Record<string, unknown>)
              : undefined,
          );
          // The storyboard table doubles as the structured shot table's source.
          // Derive rows here too, so writing it via the tool (not only via the
          // captured <storyboardTable> text) still populates the production table.
          if (k === "storyboard_table") {
            const rows = syncStoryboardRowsFromTableDoc(
              db,
              projectId,
              episode,
              content,
              taskCenter,
            );
            if (rows) {
              return projectChangeResult(
                [
                  change("episode_workspace", projectId, {
                    scriptEpisodeId: episode.id,
                    workspaceKind: k,
                  }),
                  projectChange("storyboards", { projectId, scriptEpisodeId: episode.id }),
                ],
                { ...rows },
              );
            }
          }
          return workspaceResult;
        }
        case "script_episode": {
          if (op === "delete") {
            const episode = resolveEpisode(db, projectId, data);
            if (!episode) return { error: "Script episode not found" };
            const count = deleteScriptEpisodeRows(db, projectId, [episode.id]);
            return projectChangeResult([change("script_episodes", projectId)], { ok: true, count });
          }
          const row = upsertScriptEpisode(db, projectId, data);
          return projectChangeResult(
            [projectChange("script_episodes", { projectId, scriptEpisodeId: row.id })],
            { ok: true, scriptEpisodeId: row.id, episode: row.episode, name: row.name },
          );
        }
        case "script_episodes": {
          if (op === "delete") {
            const ids = idsFromData(data, ["ids", "scriptEpisodeIds", "id", "scriptEpisodeId"]);
            const count = deleteScriptEpisodeRows(db, projectId, ids);
            return projectChangeResult([change("script_episodes", projectId)], { ok: true, count });
          }
          if (op === "replace") {
            const existing = db
              .select({ id: scriptEpisodes.id })
              .from(scriptEpisodes)
              .where(eq(scriptEpisodes.projectId, projectId))
              .all()
              .map((row) => row.id);
            deleteScriptEpisodeRows(db, projectId, existing);
          }
          const episodes = Array.isArray(data.episodes) ? data.episodes : [data];
          const saved = (episodes as Record<string, unknown>[]).map((ep) =>
            upsertScriptEpisode(db, projectId, ep),
          );
          return projectChangeResult(
            saved.map((row) =>
              projectChange("script_episodes", { projectId, scriptEpisodeId: row.id }),
            ),
            {
              ok: true,
              episodes: saved.map((row) => ({
                scriptEpisodeId: row.id,
                episode: row.episode,
                name: row.name,
              })),
            },
          );
        }
        case "script_episode_assets": {
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) return { error: "Pass scriptEpisodeId to link assets to an episode" };
          if (op === "delete" || op === "unlink") {
            const refs = toAssetRefs(
              data.assetIds ?? data.assets,
              String(data.assetKind ?? "asset"),
            );
            if (refs.length === 0) {
              db.delete(scriptEpisodeAssets)
                .where(eq(scriptEpisodeAssets.scriptEpisodeId, episode.id))
                .run();
            } else {
              for (const ref of refs) {
                db.delete(scriptEpisodeAssets)
                  .where(
                    and(
                      eq(scriptEpisodeAssets.scriptEpisodeId, episode.id),
                      eq(scriptEpisodeAssets.assetId, ref.assetId),
                      eq(scriptEpisodeAssets.assetKind, ref.assetKind),
                    ),
                  )
                  .run();
              }
            }
            return projectChangeResult(
              [
                change("assets", projectId, { scriptEpisodeId: episode.id }),
                change("derived_assets", projectId, { scriptEpisodeId: episode.id }),
              ],
              { ok: true },
            );
          }
          const refs = toAssetRefs(data.assetIds ?? data.assets, String(data.assetKind ?? "asset"));
          if (data.replace === true) {
            db.delete(scriptEpisodeAssets)
              .where(eq(scriptEpisodeAssets.scriptEpisodeId, episode.id))
              .run();
          }
          for (const ref of refs) {
            db.insert(scriptEpisodeAssets)
              .values({
                id: newId("sea"),
                projectId,
                scriptEpisodeId: episode.id,
                assetId: ref.assetId,
                assetKind: ref.assetKind,
                createdAt: timestamp,
              })
              .onConflictDoNothing()
              .run();
          }
          return projectChangeResult(
            [
              projectChange("assets", { projectId, scriptEpisodeId: episode.id }),
              projectChange("derived_assets", { projectId, scriptEpisodeId: episode.id }),
            ],
            { ok: true, scriptEpisodeId: episode.id, count: refs.length },
          );
        }
        case "storyboards": {
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) {
            return {
              error:
                "Storyboard rows belong to a script episode — include scriptEpisodeId (or episode number) in the data.",
            };
          }
          if (op === "delete") {
            const count = deleteStoryboardRows(db, projectId, idsFromData(data), taskCenter);
            return projectChangeResult(
              [change("storyboards", projectId, { scriptEpisodeId: episode.id })],
              { ok: true, count },
            );
          }
          if (op === "replace") {
            const ids = db
              .select({ id: storyboards.id })
              .from(storyboards)
              .where(
                and(
                  eq(storyboards.projectId, projectId),
                  eq(storyboards.scriptEpisodeId, episode.id),
                ),
              )
              .all()
              .map((row) => row.id);
            deleteStoryboardRows(db, projectId, ids, taskCenter);
          }
          const rows = Array.isArray(data.rows) ? (data.rows as Record<string, unknown>[]) : [];
          if (rows.length === 0) return { error: "Provide rows: [...] to write storyboards" };
          const catalog = assetMentionCatalog(db, projectId);
          const ids: string[] = [];
          for (const [i, row] of rows.entries()) {
            const normalized = normalizeStoryboardInput(row, i);
            const shouldReplaceRefs = rowCarriesAssetRefs(row);
            const resolved = shouldReplaceRefs
              ? resolveStoryboardAssetRefs(row, catalog)
              : { refs: [], unresolved: [] };
            const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));
            const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
            if (invalid.length > 0) {
              return {
                error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}`,
              };
            }
            const { id } = upsertStoryboardRowBySlot(db, {
              id: typeof row.id === "string" ? row.id : undefined,
              projectId,
              scriptEpisodeId: episode.id,
              episode: episode.episode,
              sceneNo: normalized.sceneNo,
              order: normalized.order,
              durationSec: normalized.durationSec,
              trackId: normalized.trackId,
              visualPrompt: normalized.visualPrompt,
              videoDesc: normalized.videoDesc,
              relatedAssetIds: shouldReplaceRefs ? refs.map((r) => r.assetId) : undefined,
              subtitle: normalized.subtitle,
              timestamp,
            });
            if (shouldReplaceRefs) replaceStoryboardAssets(db, projectId, id, refs);
            ids.push(id);
          }
          return projectChangeResult(
            [projectChange("storyboards", { projectId, scriptEpisodeId: episode.id })],
            { ok: true, scriptEpisodeId: episode.id, storyboardIds: ids },
          );
        }
        case "storyboard_assets": {
          const storyboardId = String(data.storyboardId ?? "");
          const row = storyboardId
            ? db.select().from(storyboards).where(eq(storyboards.id, storyboardId)).get()
            : undefined;
          if (!row) return { error: `Storyboard not found: ${storyboardId}` };
          if (op === "delete" || op === "unlink") {
            const refs = toAssetRefs(data.assetIds ?? data.assets);
            if (refs.length === 0) {
              db.delete(storyboardAssets)
                .where(eq(storyboardAssets.storyboardId, storyboardId))
                .run();
            } else {
              for (const ref of refs) {
                db.delete(storyboardAssets)
                  .where(
                    and(
                      eq(storyboardAssets.storyboardId, storyboardId),
                      eq(storyboardAssets.assetId, ref.assetId),
                      eq(storyboardAssets.assetKind, ref.assetKind),
                    ),
                  )
                  .run();
              }
            }
            return projectChangeResult(
              [
                projectChange("storyboards", {
                  projectId,
                  ...(row.scriptEpisodeId ? { scriptEpisodeId: row.scriptEpisodeId } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const catalog = assetMentionCatalog(db, projectId);
          const resolved = resolveStoryboardAssetRefs(data, catalog);
          const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));
          const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
          if (invalid.length > 0) {
            return { error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}` };
          }
          replaceStoryboardAssets(db, projectId, storyboardId, refs);
          db.update(storyboards)
            .set({ relatedAssetIds: refs.map((r) => r.assetId), updatedAt: timestamp })
            .where(eq(storyboards.id, storyboardId))
            .run();
          return projectChangeResult(
            [
              projectChange("storyboards", {
                projectId,
                ...(row.scriptEpisodeId ? { scriptEpisodeId: row.scriptEpisodeId } : {}),
              }),
            ],
            { ok: true, storyboardId, count: refs.length },
          );
        }
        case "video_tracks": {
          const episode = resolveEpisode(db, projectId, data);
          if (!episode) {
            return {
              error:
                "Video tracks belong to a script episode — include scriptEpisodeId (or episode number) in the data.",
            };
          }
          if (op === "delete") {
            const count = deleteVideoTrackRows(db, projectId, idsFromData(data), taskCenter);
            return projectChangeResult(
              [change("video_tracks", projectId, { scriptEpisodeId: episode.id })],
              { ok: true, count },
            );
          }
          if (op === "replace") {
            const ids = db
              .select({ id: videoTracks.id })
              .from(videoTracks)
              .where(
                and(
                  eq(videoTracks.projectId, projectId),
                  eq(videoTracks.scriptEpisodeId, episode.id),
                ),
              )
              .all()
              .map((row) => row.id);
            deleteVideoTrackRows(db, projectId, ids, taskCenter);
          }
          const tracks = Array.isArray(data.tracks)
            ? (data.tracks as Record<string, unknown>[])
            : [];
          if (tracks.length === 0) return { error: "Provide tracks: [...] to write video tracks" };
          const ids: string[] = [];
          for (const [i, track] of tracks.entries()) {
            const existing =
              typeof track.id === "string"
                ? db.select().from(videoTracks).where(eq(videoTracks.id, track.id)).get()
                : undefined;
            const id = existing?.id ?? newId("trk");
            const storyboardIds = Array.isArray(track.storyboardIds)
              ? (track.storyboardIds as string[])
              : typeof track.storyboardId === "string"
                ? [track.storyboardId]
                : [];
            if (existing) {
              db.update(videoTracks)
                .set({
                  scriptEpisodeId: episode.id,
                  ...(track.order !== undefined ? { order: Number(track.order) } : {}),
                  ...(track.prompt !== undefined ? { prompt: String(track.prompt) } : {}),
                  ...(track.durationSec !== undefined
                    ? { durationSec: Number(track.durationSec) }
                    : {}),
                  ...(storyboardIds[0] ? { storyboardId: storyboardIds[0] } : {}),
                  updatedAt: timestamp,
                })
                .where(eq(videoTracks.id, id))
                .run();
            } else {
              db.insert(videoTracks)
                .values({
                  id,
                  projectId,
                  scriptEpisodeId: episode.id,
                  order: Number(track.order ?? i),
                  storyboardId: storyboardIds[0] ?? null,
                  prompt: String(track.prompt ?? ""),
                  durationSec: Number(track.durationSec ?? 5),
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })
                .run();
            }
            if (storyboardIds.length > 0) {
              replaceTrackStoryboards(db, projectId, id, storyboardIds);
            }
            ids.push(id);
          }
          return projectChangeResult(
            [projectChange("video_tracks", { projectId, scriptEpisodeId: episode.id })],
            { ok: true, scriptEpisodeId: episode.id, trackIds: ids },
          );
        }
        case "video_track_storyboards": {
          const videoTrackId = String(data.videoTrackId ?? "");
          const track = videoTrackId
            ? db.select().from(videoTracks).where(eq(videoTracks.id, videoTrackId)).get()
            : undefined;
          if (!track) return { error: `Video track not found: ${videoTrackId}` };
          if (op === "delete" || op === "unlink") {
            const storyboardIds = Array.isArray(data.storyboardIds)
              ? (data.storyboardIds as string[])
              : [];
            if (storyboardIds.length === 0) {
              replaceTrackStoryboards(db, projectId, videoTrackId, []);
            } else {
              db.delete(videoTrackStoryboards)
                .where(
                  and(
                    eq(videoTrackStoryboards.videoTrackId, videoTrackId),
                    inArray(videoTrackStoryboards.storyboardId, storyboardIds),
                  ),
                )
                .run();
            }
            db.update(videoTracks)
              .set({ storyboardId: null, updatedAt: timestamp })
              .where(eq(videoTracks.id, videoTrackId))
              .run();
            return projectChangeResult(
              [
                projectChange("video_tracks", {
                  projectId,
                  ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const storyboardIds = Array.isArray(data.storyboardIds)
            ? (data.storyboardIds as string[])
            : [];
          replaceTrackStoryboards(db, projectId, videoTrackId, storyboardIds);
          db.update(videoTracks)
            .set({ storyboardId: storyboardIds[0] ?? null, updatedAt: timestamp })
            .where(eq(videoTracks.id, videoTrackId))
            .run();
          return projectChangeResult(
            [
              projectChange("video_tracks", {
                projectId,
                ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
              }),
            ],
            { ok: true, videoTrackId, count: storyboardIds.length },
          );
        }
        case "video_track_references": {
          const videoTrackId = String(data.videoTrackId ?? "");
          const track = videoTrackId
            ? db.select().from(videoTracks).where(eq(videoTracks.id, videoTrackId)).get()
            : undefined;
          if (!track) return { error: `Video track not found: ${videoTrackId}` };
          if (op === "delete" || op === "unlink") {
            const refs = Array.isArray(data.references)
              ? (data.references as Record<string, unknown>[])
              : [];
            if (refs.length === 0) {
              replaceTrackReferences(db, projectId, videoTrackId, []);
            } else {
              for (const ref of refs) {
                if (typeof ref.sourceKind !== "string" || typeof ref.sourceId !== "string")
                  continue;
                db.delete(videoTrackReferences)
                  .where(
                    and(
                      eq(videoTrackReferences.videoTrackId, videoTrackId),
                      eq(videoTrackReferences.sourceKind, ref.sourceKind),
                      eq(videoTrackReferences.sourceId, ref.sourceId),
                    ),
                  )
                  .run();
              }
            }
            return projectChangeResult(
              [
                projectChange("video_tracks", {
                  projectId,
                  ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
                }),
              ],
              { ok: true },
            );
          }
          const refs = Array.isArray(data.references)
            ? (data.references as Record<string, unknown>[])
                .filter((r) => typeof r.sourceKind === "string" && typeof r.sourceId === "string")
                .map((r) => ({
                  sourceKind: String(r.sourceKind),
                  sourceId: String(r.sourceId),
                  role: r.role !== undefined ? String(r.role) : undefined,
                }))
            : [];
          replaceTrackReferences(db, projectId, videoTrackId, refs);
          return projectChangeResult(
            [
              projectChange("video_tracks", {
                projectId,
                ...(track.scriptEpisodeId ? { scriptEpisodeId: track.scriptEpisodeId } : {}),
              }),
            ],
            { ok: true, videoTrackId, count: refs.length },
          );
        }
        case "assets": {
          if (op === "delete") {
            const count = deleteAssetRows(
              db,
              projectId,
              idsFromData(data, ["ids", "assetIds", "id", "assetId"]),
              taskCenter,
            );
            return projectChangeResult(
              [change("assets", projectId), change("derived_assets", projectId)],
              {
                ok: true,
                count,
              },
            );
          }
          const rows = Array.isArray(data.assets)
            ? (data.assets as Record<string, unknown>[])
            : [data];
          const episode = resolveEpisode(db, projectId, data);
          const ids: string[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            if (!name) continue;
            const existing = db
              .select()
              .from(assets)
              .where(and(eq(assets.projectId, projectId), eq(assets.name, name)))
              .get();
            const id = existing?.id ?? newId("ast");
            const type = String(row.type ?? existing?.type ?? "character");
            const description =
              row.description !== undefined
                ? String(row.description)
                : (existing?.description ?? "");
            const rawPrompt =
              row.prompt !== undefined ? String(row.prompt) : (existing?.prompt ?? "");
            const prompt = await polishProjectAssetPrompt(db, projectId, {
              type,
              name,
              description,
              prompt: rawPrompt,
              source: "agent_asset_prompt_polish",
            });
            if (existing) {
              db.update(assets)
                .set({
                  type,
                  description,
                  prompt,
                  updatedAt: timestamp,
                })
                .where(eq(assets.id, id))
                .run();
            } else {
              db.insert(assets)
                .values({
                  id,
                  projectId,
                  type,
                  name,
                  description,
                  prompt,
                  createdAt: timestamp,
                  updatedAt: timestamp,
                })
                .run();
            }
            if (episode) {
              db.insert(scriptEpisodeAssets)
                .values({
                  id: newId("sea"),
                  projectId,
                  scriptEpisodeId: episode.id,
                  assetId: id,
                  createdAt: timestamp,
                })
                .onConflictDoNothing()
                .run();
            }
            ids.push(id);
          }
          return projectChangeResult(
            [
              projectChange("assets", {
                projectId,
                ...(episode ? { scriptEpisodeId: episode.id } : {}),
              }),
            ],
            { ok: true, assetIds: ids, ...(episode ? { scriptEpisodeId: episode.id } : {}) },
          );
        }
        case "derived_assets": {
          if (op === "delete") {
            const count = deleteDerivedAssetRows(
              db,
              projectId,
              idsFromData(data, ["ids", "derivedAssetIds", "id", "derivedAssetId"]),
              taskCenter,
            );
            return projectChangeResult([change("derived_assets", projectId)], { ok: true, count });
          }
          const rows = Array.isArray(data.derivedAssets)
            ? (data.derivedAssets as Record<string, unknown>[])
            : [data];
          const episode = resolveEpisode(db, projectId, data);
          const ids: string[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            let baseAssetId = typeof row.baseAssetId === "string" ? row.baseAssetId : "";
            if (!baseAssetId && typeof row.baseAssetName === "string") {
              baseAssetId =
                db
                  .select({ id: assets.id })
                  .from(assets)
                  .where(and(eq(assets.projectId, projectId), eq(assets.name, row.baseAssetName)))
                  .get()?.id ?? "";
            }
            if (!name || !baseAssetId) continue;
            const baseAsset = db.select().from(assets).where(eq(assets.id, baseAssetId)).get();
            if (!baseAsset) continue;
            const existing = db
              .select()
              .from(derivedAssets)
              .where(and(eq(derivedAssets.baseAssetId, baseAssetId), eq(derivedAssets.name, name)))
              .get();
            const id = existing?.id ?? newId("dst");
            const usageScenario =
              row.usageScenario !== undefined
                ? String(row.usageScenario)
                : (existing?.usageScenario ?? "");
            const rawPrompt =
              row.prompt !== undefined ? String(row.prompt) : (existing?.prompt ?? "");
            const prompt = await polishProjectAssetPrompt(db, projectId, {
              type: baseAsset.type,
              name: `${baseAsset.name} · ${name}`,
              description: [baseAsset.description, usageScenario, rawPrompt]
                .filter(Boolean)
                .join("\n"),
              prompt: rawPrompt,
              derivative: true,
              source: "agent_asset_prompt_polish",
            });
            if (existing) {
              db.update(derivedAssets)
                .set({
                  ...(row.kind !== undefined ? { kind: String(row.kind) } : {}),
                  prompt,
                  usageScenario,
                })
                .where(eq(derivedAssets.id, id))
                .run();
            } else {
              db.insert(derivedAssets)
                .values({
                  id,
                  projectId,
                  baseAssetId,
                  kind: String(row.kind ?? "other"),
                  name,
                  prompt,
                  usageScenario,
                  createdAt: timestamp,
                })
                .run();
            }
            if (episode) {
              db.insert(scriptEpisodeAssets)
                .values({
                  id: newId("sea"),
                  projectId,
                  scriptEpisodeId: episode.id,
                  assetId: id,
                  assetKind: "derived_asset",
                  createdAt: timestamp,
                })
                .onConflictDoNothing()
                .run();
            }
            ids.push(id);
          }
          return projectChangeResult(
            [
              projectChange("derived_assets", {
                projectId,
                ...(episode ? { scriptEpisodeId: episode.id } : {}),
              }),
            ],
            {
              ok: true,
              derivedAssetIds: ids,
              ...(episode ? { scriptEpisodeId: episode.id } : {}),
            },
          );
        }
        case "chapter_events": {
          if (op === "delete") {
            const ids = idsFromData(data);
            const count = deleteChapterEventsAndResequence(db, projectId, {
              ids,
              chapterId: typeof data.chapterId === "string" ? data.chapterId : undefined,
            });
            return projectChangeResult([change("chapter_events", projectId)], {
              ok: true,
              count,
            });
          }
          const events = Array.isArray(data.events) ? data.events : [data];
          const inputs = (events as Record<string, unknown>[]).map((event, index) => ({
            ...event,
            chapterId: String(event.chapterId ?? data.chapterId ?? ""),
            coreEvent: String(event.coreEvent ?? ""),
            order:
              typeof event.order === "number" ? event.order : op === "replace" ? index : undefined,
          }));
          let ids: string[];
          if (op === "replace" && typeof data.chapterId === "string") {
            ids = replaceChapterEventsForChapter(db, projectId, data.chapterId, inputs);
          } else if (op === "replace") {
            ids = replaceProjectChapterEvents(db, projectId, inputs);
          } else {
            ids = upsertChapterEventsInStoryOrder(db, projectId, inputs);
          }
          return projectChangeResult([change("chapter_events", projectId)], {
            ok: true,
            count: events.length,
            eventIds: ids,
          });
        }
        case "chapters": {
          if (op === "delete") {
            const count = deleteChapterRows(db, projectId, idsFromData(data));
            return projectChangeResult([change("chapters", projectId)], { ok: true, count });
          }
          if (op === "replace") {
            const existing = db
              .select({ id: chapters.id })
              .from(chapters)
              .where(eq(chapters.projectId, projectId))
              .all()
              .map((row) => row.id);
            deleteChapterRows(db, projectId, existing);
          }
          const rows = rowsFromData(data, "chapters");
          const ids: string[] = [];
          for (const [i, row] of rows.entries()) {
            const id = typeof row.id === "string" ? row.id : newId("chp");
            const existing =
              typeof row.id === "string"
                ? db.select().from(chapters).where(eq(chapters.id, row.id)).get()
                : typeof row.index === "number" && typeof row.novelId === "string"
                  ? db
                      .select()
                      .from(chapters)
                      .where(
                        and(
                          eq(chapters.projectId, projectId),
                          eq(chapters.novelId, row.novelId),
                          eq(chapters.index, row.index),
                        ),
                      )
                      .get()
                  : undefined;
            const chapterId = existing?.id ?? id;
            const content = String(row.content ?? existing?.content ?? "");
            const values = {
              novelId: String(row.novelId ?? existing?.novelId ?? ""),
              projectId,
              index: Number(row.index ?? existing?.index ?? i),
              title: String(row.title ?? existing?.title ?? `Chapter ${i + 1}`),
              content,
              wordCount: Number(row.wordCount ?? wordCount(content)),
              outline: String(row.outline ?? existing?.outline ?? ""),
              summary: String(row.summary ?? existing?.summary ?? ""),
              writeState: String(row.writeState ?? existing?.writeState ?? "idle"),
              writeError:
                row.writeError === null
                  ? null
                  : row.writeError !== undefined
                    ? String(row.writeError)
                    : (existing?.writeError ?? null),
              eventState: String(row.eventState ?? existing?.eventState ?? "idle"),
              eventError:
                row.eventError === null
                  ? null
                  : row.eventError !== undefined
                    ? String(row.eventError)
                    : (existing?.eventError ?? null),
            };
            if (!values.novelId) return { error: "chapters require novelId" };
            if (existing) db.update(chapters).set(values).where(eq(chapters.id, chapterId)).run();
            else
              db.insert(chapters)
                .values({ id: chapterId, ...values })
                .run();
            ids.push(chapterId);
          }
          return projectChangeResult(
            ids.map((id) => change("chapters", projectId, { objectId: id })),
            { ok: true, chapterIds: ids },
          );
        }
        case "character_bios": {
          if (op === "delete") {
            const ids = idsFromData(data);
            if (ids.length > 0) {
              db.delete(characterBios)
                .where(and(eq(characterBios.projectId, projectId), inArray(characterBios.id, ids)))
                .run();
            }
            return projectChangeResult([change("character_bios", projectId)], {
              ok: true,
              count: ids.length,
            });
          }
          if (op === "replace")
            db.delete(characterBios).where(eq(characterBios.projectId, projectId)).run();
          const rows = rowsFromData(data, "bios");
          const ids: string[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            if (!name) continue;
            const existing =
              typeof row.id === "string"
                ? db.select().from(characterBios).where(eq(characterBios.id, row.id)).get()
                : db
                    .select()
                    .from(characterBios)
                    .where(
                      and(eq(characterBios.projectId, projectId), eq(characterBios.name, name)),
                    )
                    .get();
            const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("bio"));
            const values = {
              projectId,
              name,
              gender: String(row.gender ?? existing?.gender ?? ""),
              age: String(row.age ?? existing?.age ?? ""),
              identity: String(row.identity ?? existing?.identity ?? ""),
              personality: String(row.personality ?? existing?.personality ?? ""),
              appearance: String(row.appearance ?? existing?.appearance ?? ""),
              arc: String(row.arc ?? existing?.arc ?? ""),
              speechStyle: String(row.speechStyle ?? existing?.speechStyle ?? ""),
              bio: String(row.bio ?? existing?.bio ?? ""),
            };
            if (existing)
              db.update(characterBios).set(values).where(eq(characterBios.id, id)).run();
            else
              db.insert(characterBios)
                .values({ id, ...values })
                .run();
            ids.push(id);
          }
          return projectChangeResult([change("character_bios", projectId)], {
            ok: true,
            bioIds: ids,
          });
        }
        case "worldbuilding": {
          if (op === "delete") {
            const ids = idsFromData(data);
            if (ids.length > 0) {
              db.delete(worldbuilding)
                .where(and(eq(worldbuilding.projectId, projectId), inArray(worldbuilding.id, ids)))
                .run();
            }
            return projectChangeResult([change("worldbuilding", projectId)], {
              ok: true,
              count: ids.length,
            });
          }
          if (op === "replace")
            db.delete(worldbuilding).where(eq(worldbuilding.projectId, projectId)).run();
          const rows = rowsFromData(data, "entries");
          const ids: string[] = [];
          for (const row of rows) {
            const title = String(row.title ?? "").trim();
            if (!title) continue;
            const existing =
              typeof row.id === "string"
                ? db.select().from(worldbuilding).where(eq(worldbuilding.id, row.id)).get()
                : db
                    .select()
                    .from(worldbuilding)
                    .where(
                      and(eq(worldbuilding.projectId, projectId), eq(worldbuilding.title, title)),
                    )
                    .get();
            const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("wld"));
            const values = {
              projectId,
              title,
              category: String(row.category ?? existing?.category ?? "general"),
              content: String(row.content ?? existing?.content ?? ""),
              updatedAt: timestamp,
            };
            if (existing)
              db.update(worldbuilding).set(values).where(eq(worldbuilding.id, id)).run();
            else
              db.insert(worldbuilding)
                .values({ id, ...values })
                .run();
            ids.push(id);
          }
          return projectChangeResult([change("worldbuilding", projectId)], {
            ok: true,
            worldIds: ids,
          });
        }
        case "episode_outlines": {
          if (op === "delete") {
            const ids = idsFromData(data);
            if (ids.length > 0) {
              db.delete(episodeOutlines)
                .where(
                  and(eq(episodeOutlines.projectId, projectId), inArray(episodeOutlines.id, ids)),
                )
                .run();
            }
            return projectChangeResult([change("episode_outlines", projectId)], {
              ok: true,
              count: ids.length,
            });
          }
          if (op === "replace")
            db.delete(episodeOutlines).where(eq(episodeOutlines.projectId, projectId)).run();
          const rows = rowsFromData(data, "outlines");
          const ids: string[] = [];
          for (const row of rows) {
            const episode = Number(row.episode ?? 1);
            const existing =
              typeof row.id === "string"
                ? db.select().from(episodeOutlines).where(eq(episodeOutlines.id, row.id)).get()
                : db
                    .select()
                    .from(episodeOutlines)
                    .where(
                      and(
                        eq(episodeOutlines.projectId, projectId),
                        eq(episodeOutlines.episode, episode),
                      ),
                    )
                    .get();
            const id = existing?.id ?? (typeof row.id === "string" ? row.id : newId("eol"));
            const values = {
              projectId,
              episode,
              title: String(row.title ?? existing?.title ?? ""),
              summary: String(row.summary ?? existing?.summary ?? ""),
              hook: String(row.hook ?? existing?.hook ?? ""),
              paywallPoint: Boolean(row.paywallPoint ?? existing?.paywallPoint ?? false),
              coveredEventIds: Array.isArray(row.coveredEventIds)
                ? (row.coveredEventIds as string[])
                : (existing?.coveredEventIds ?? []),
              durationSec: Number(row.durationSec ?? existing?.durationSec ?? 0),
            };
            if (existing)
              db.update(episodeOutlines).set(values).where(eq(episodeOutlines.id, id)).run();
            else
              db.insert(episodeOutlines)
                .values({ id, ...values })
                .run();
            ids.push(id);
          }
          return projectChangeResult([change("episode_outlines", projectId)], {
            ok: true,
            outlineIds: ids,
          });
        }
        case "creative_memory": {
          if (op === "delete") {
            const ids = idsFromData(data);
            if (ids.length > 0) {
              db.delete(creativeMemory)
                .where(
                  and(eq(creativeMemory.projectId, projectId), inArray(creativeMemory.id, ids)),
                )
                .run();
            }
            return projectChangeResult([change("creative_memory", projectId)], {
              ok: true,
              count: ids.length,
            });
          }
          db.insert(creativeMemory)
            .values({
              id: newId("mem"),
              projectId,
              kind: String(data.kind ?? "project_setting"),
              title: String(data.title ?? "untitled"),
              content: JSON.stringify(data),
              createdAt: timestamp,
              updatedAt: timestamp,
            })
            .run();
          return projectChangeResult([change("creative_memory", projectId)], { ok: true });
        }
        default:
          return { error: `Write not supported for kind: ${kind}` };
      }
    },

    async searchMemory(query) {
      return db
        .select()
        .from(creativeMemory)
        .where(
          and(eq(creativeMemory.projectId, projectId), like(creativeMemory.content, `%${query}%`)),
        )
        .limit(20)
        .all();
    },

    async createTask(input) {
      const type = input.type as TaskType;
      const relatedObject = (input.relatedObject as { kind: string; id: string } | null) ?? null;
      const payload = (input.payload as Record<string, unknown>) ?? {};
      if (type === "chapter_writing" && relatedObject?.kind === "chapter") {
        const instruction =
          typeof payload.instruction === "string" ? payload.instruction : undefined;
        assertChapterWritingAllowed(db, projectId, [relatedObject.id], instruction);
        const chapter = db
          .select({
            id: chapters.id,
            novelId: chapters.novelId,
            title: chapters.title,
            index: chapters.index,
          })
          .from(chapters)
          .where(and(eq(chapters.projectId, projectId), eq(chapters.id, relatedObject.id)))
          .get();
        if (!chapter) return { error: "chapter_not_found" };
        const result = enqueueChapterWritingResult(db, taskCenter, projectId, {
          id: chapter.id,
          novelId: chapter.novelId,
          title: chapter.title,
          index: chapter.index,
          chain: Boolean(payload.chain),
          instruction,
        });
        return projectChangeResult([projectChange("tasks", { projectId })], {
          taskId: result.task.id,
          state: result.task.state,
          reused: result.reused,
        });
      }
      const explicitModel = (input.model as string | null) ?? null;
      const result = taskCenter.createOrReuseActive({
        projectId,
        type,
        relatedObject,
        model: defaultModelRefForTaskType(db, projectId, type, explicitModel),
        description: String(input.description ?? ""),
        payload,
      });
      return projectChangeResult([projectChange("tasks", { projectId })], {
        taskId: result.task.id,
        state: result.task.state,
        reused: result.reused,
      });
    },

    async cancelTask(taskId) {
      const task = taskCenter.get(taskId);
      if (!task || task.projectId !== projectId) return { error: "not_found" };
      taskCenter.cancel(taskId);
      const updated = taskCenter.get(taskId);
      return { taskId, state: updated?.state ?? task.state };
    },

    async cancelAllTasks() {
      return taskCenter.cancelAll(projectId);
    },

    /**
     * Auto-capture of XML-tagged skill outputs from chat text. Skills wrap
     * durable documents in tags (<storySkeleton>, <adaptationStrategy>,
     * <scriptItem name="…">, <scriptPlan>, <storyboardTable>); the session
     * funnels every assistant message through here so those documents are
     * persisted even when the model never calls write_project_state.
     */
    async captureStructured(text, context) {
      const parsed = parseTaggedOutputs(text);
      const captured: Record<string, unknown> = {};

      if (parsed.storySkeleton) {
        captured.storySkeleton = upsertScriptWorkspace(
          db,
          projectId,
          "skeleton",
          parsed.storySkeleton,
        );
      }
      if (parsed.adaptationStrategy) {
        captured.adaptationStrategy = upsertScriptWorkspace(
          db,
          projectId,
          "strategy",
          parsed.adaptationStrategy,
        );
      }
      if (parsed.scriptItems.length > 0) {
        const rows = parsed.scriptItems.map((item) => {
          const row = upsertScriptEpisode(db, projectId, {
            name: item.name,
            content: item.content,
            ...(item.episode !== null ? { episode: item.episode } : {}),
          });
          return { scriptEpisodeId: row.id, episode: row.episode, name: row.name };
        });
        captured.scriptEpisodes = projectChangeResult(
          rows.map((row) =>
            projectChange("script_episodes", {
              projectId,
              scriptEpisodeId: row.scriptEpisodeId,
            }),
          ),
          { episodes: rows },
        );
      }

      // Episode-scoped documents: the target EP comes from tag attributes
      // when present, else the only episode, else the most recently updated.
      const episodeScoped: {
        kind: string;
        block: { attrs: Record<string, string>; content: string };
      }[] = [];
      if (parsed.scriptPlan)
        episodeScoped.push({ kind: "shooting_plan", block: parsed.scriptPlan });
      if (parsed.storyboardTable) {
        episodeScoped.push({ kind: "storyboard_table", block: parsed.storyboardTable });
      }
      for (const { kind, block } of episodeScoped) {
        const inferredRef = inferEpisodeCaptureRef(
          block.attrs,
          context?.userText,
          context?.scriptEpisodeId,
        );
        const target = resolveCaptureEpisode(db, projectId, inferredRef);
        if (target) {
          captured[kind] = upsertEpisodeWorkspace(db, projectId, target.id, kind, block.content);
          // The storyboard table is dual-natured: a human-readable doc AND the
          // source for the structured shot table. Derive rows from it so the
          // production table isn't empty after the agent "writes the storyboard".
          if (kind === "storyboard_table") {
            const rows = syncStoryboardRowsFromTableDoc(
              db,
              projectId,
              target,
              block.content,
              taskCenter,
            );
            if (rows) {
              captured.storyboards = projectChangeResult(
                [projectChange("storyboards", { projectId, scriptEpisodeId: target.id })],
                rows,
              );
            }
          }
        }
      }

      if (parsed.storyboardItems && parsed.storyboardItems.length > 0) {
        const firstBlock = parsed.storyboardItems[0];
        if (firstBlock) {
          const inferredRef = inferEpisodeCaptureRef(
            firstBlock.attrs,
            context?.userText,
            context?.scriptEpisodeId,
          );
          const target = resolveCaptureEpisode(db, projectId, inferredRef);
          if (target) {
            const existingIds = db
              .select({ id: storyboards.id })
              .from(storyboards)
              .where(
                and(
                  eq(storyboards.projectId, projectId),
                  eq(storyboards.scriptEpisodeId, target.id),
                ),
              )
              .all()
              .map((row) => row.id);
            deleteStoryboardRows(db, projectId, existingIds, taskCenter);

            const catalog = assetMentionCatalog(db, projectId);
            const timestamp = now();
            const savedIds: string[] = [];

            for (const [i, item] of parsed.storyboardItems.entries()) {
              const attrs = item.attrs;

              let parsedVideoDesc: Record<string, unknown> = {};
              if (attrs.videoDesc) {
                try {
                  parsedVideoDesc = JSON.parse(attrs.videoDesc);
                } catch (e) {
                  parsedVideoDesc = { visual: attrs.videoDesc };
                }
              }

              let associateAssetsIds: string[] = [];
              if (attrs.associateAssetsIds) {
                try {
                  associateAssetsIds = JSON.parse(attrs.associateAssetsIds);
                } catch (e) {
                  // Ignore parse errors
                }
              }

              const rowData = {
                sceneNo: attrs.sceneNo ? Number(attrs.sceneNo) : undefined,
                order: attrs.order ? Number(attrs.order) : undefined,
                durationSec: attrs.durationSec
                  ? Number(attrs.durationSec)
                  : attrs.duration
                    ? Number(attrs.duration)
                    : undefined,
                trackId: attrs.trackId ?? attrs.track ?? null,
                visualPrompt: attrs.visualPrompt ?? attrs.prompt ?? "",
                subtitle: attrs.subtitle ?? attrs.dialogue ?? "",
                videoDesc: parsedVideoDesc,
                associateAssetsIds,
              };

              const normalized = normalizeStoryboardInput(rowData, i);
              const shouldReplaceRefs = rowCarriesAssetRefs(rowData);
              const resolved = shouldReplaceRefs
                ? resolveStoryboardAssetRefs(rowData, catalog)
                : { refs: [], unresolved: [] };
              const refs = resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind }));

              const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
              if (invalid.length > 0) {
                console.warn(
                  `[captureStructured] Invalid storyboard asset reference(s): ${invalid.join(", ")}`,
                );
              }

              const { id } = upsertStoryboardRowBySlot(db, {
                id: attrs.id,
                projectId,
                scriptEpisodeId: target.id,
                episode: target.episode,
                sceneNo: normalized.sceneNo,
                order: normalized.order,
                durationSec: normalized.durationSec,
                trackId: normalized.trackId,
                visualPrompt: normalized.visualPrompt,
                videoDesc: normalized.videoDesc,
                relatedAssetIds: shouldReplaceRefs ? refs.map((r) => r.assetId) : undefined,
                subtitle: normalized.subtitle,
                timestamp,
              });
              if (shouldReplaceRefs) replaceStoryboardAssets(db, projectId, id, refs);
              savedIds.push(id);
            }

            captured.storyboards = projectChangeResult(
              [projectChange("storyboards", { projectId, scriptEpisodeId: target.id })],
              { ok: true, scriptEpisodeId: target.id, storyboardIds: savedIds },
            );
          }
        }
      }
      return captured;
    },
  };
}

export class AgentSessionNotFoundError extends Error {
  constructor() {
    super("agent_session_not_found");
    this.name = "AgentSessionNotFoundError";
  }
}

export function getAgentSession(
  projectId: string,
  sessionId?: string | null,
): { session: AgentSession; idle: IdleManager } {
  const persisted = resolveAgentSessionRow(projectId, sessionId);
  if (sessionId) {
    const existing = sessions.get(sessionId);
    if (existing) {
      if (existing.session.projectId !== projectId) throw new AgentSessionNotFoundError();
      return existing;
    }
    if (!persisted) throw new AgentSessionNotFoundError();
  }

  const resolvedSessionId = persisted?.id ?? newId("ses");
  const existing = sessions.get(resolvedSessionId);
  if (existing) {
    if (existing.session.projectId !== projectId) throw new AgentSessionNotFoundError();
    return existing;
  }

  const skills = skillSource();
  const tools = buildAgentToolRegistry(skills);

  // Global orchestration settings + per-project model override. Both are read
  // at session start — the prompt itself stays free of them (cache stability).
  const agentSettings = readAgentSettings();
  const { db } = serverContext();
  const projectRow = db
    .select({ projectType: projects.projectType })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const model = defaultTextModelName(db, projectId);

  // The scenario (projects.projectType) selects the agent's role prompt. The
  // default comic_drama scenario leaves rolePrompt undefined → DEFAULT_ROLE_PROMPT,
  // keeping the frozen prompt (and prefix cache) byte-for-byte unchanged.
  const scenario = getScenario(projectRow?.projectType);

  // The prompt is frozen here — project titles, styles, and model choices are
  // deliberately NOT part of it (cache stability).
  const prompt = new FrozenPrompt({
    rolePrompt: scenario.rolePrompt ?? DEFAULT_ROLE_PROMPT,
    basePrompt: DEFAULT_BASE_PROMPT,
    skillsIndex: skills.index(),
  });
  const chunkDir = dataPath("projects", projectId, "chunks");
  const session = new AgentSession({
    sessionId: resolvedSessionId,
    projectId,
    prompt,
    llm: buildRecordingLlmClient(db, projectId, "agent_chat"),
    tools,
    skills,
    state: stateAccess(projectId),
    model,
    subagentModel: agentSettings.subagentModel ?? undefined,
    compressionThreshold: agentSettings.compressionThreshold,
    keepRecent: agentSettings.keepRecent,
    maxToolRounds: agentSettings.maxToolRounds,
    archiveChunk: async (markdown) => {
      mkdirSync(chunkDir, { recursive: true });
      const path = join(chunkDir, `chunk-${Date.now()}.md`);
      writeFileSync(path, markdown, "utf8");
      return toDataRef(path);
    },
  });
  if (persisted?.messages?.[0]) {
    const messages = persisted.messages as Parameters<typeof session.restore>[0];
    if (persisted.systemPrompt === prompt.text) {
      session.restore(messages, persisted.chunks);
    } else {
      session.restoreReplacingSystemPrompt(messages, persisted.chunks);
    }
  }

  const idle = new IdleManager(session, agentSettings.idleAfterMs);
  const entry = { session, idle };
  sessions.set(session.sessionId, entry);
  return entry;
}

export function saveAgentSession(
  projectId: string,
  sessionId: string,
  options: { makeActive?: boolean; firstUserText?: string; conversationSummary?: string } = {},
): void {
  const entry = sessions.get(sessionId);
  if (!entry) return;
  const { session } = entry;
  if (session.projectId !== projectId) throw new AgentSessionNotFoundError();
  const serialized = session.serialize();
  const timestamp = now();
  const db = serverContext().db;
  const existing = db
    .select()
    .from(agentSessions)
    .where(eq(agentSessions.id, session.sessionId))
    .get();
  const title =
    storedConversationTitle(existing?.title) ||
    conversationTitle({
      summary: options.conversationSummary,
      firstUserText: options.firstUserText,
      messages: serialized.messages,
    });

  if (existing) {
    db.update(agentSessions)
      .set({
        systemPrompt: serialized.systemPrompt,
        messages: serialized.messages,
        chunks: serialized.chunks,
        title,
        lastMessageAt: timestamp,
        updatedAt: timestamp,
      })
      .where(eq(agentSessions.id, session.sessionId))
      .run();
  } else {
    db.insert(agentSessions)
      .values({
        id: session.sessionId,
        projectId,
        systemPrompt: serialized.systemPrompt,
        messages: serialized.messages,
        chunks: serialized.chunks,
        model: "",
        title,
        deletedAt: 0,
        lastMessageAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }
  if (options.makeActive) setActiveAgentSessionId(projectId, session.sessionId);
}

export function loadAgentTranscript(
  projectId: string,
  sessionId: string,
  legacyMessages: AgentTranscriptMessage[] = [],
): AgentTranscriptSnapshot {
  const db = serverContext().db;
  const row = db
    .select({ transcript: agentSessions.transcript })
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .get();
  let snapshot = normalizeAgentTranscript(row?.transcript);
  if (snapshot.messages.length === 0 && legacyMessages.length > 0) {
    snapshot = normalizeAgentTranscript({
      version: 1,
      messages: legacyMessages,
      pendingUserQuestion: null,
      turn: null,
      revision: 1,
    });
    saveAgentTranscript(projectId, sessionId, snapshot);
  }
  return snapshot;
}

export function saveAgentTranscript(
  projectId: string,
  sessionId: string,
  snapshot: AgentTranscriptSnapshot | ReturnType<typeof persistedAgentTranscript>,
): void {
  serverContext()
    .db.update(agentSessions)
    .set({ transcript: persistedAgentTranscript(normalizeAgentTranscript(snapshot)) })
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .run();
}

export function listAgentConversations(projectId: string, offset = 0, limit = 5) {
  const db = serverContext().db;
  return db
    .select({
      id: agentSessions.id,
      title: agentSessions.title,
      messages: agentSessions.messages,
      createdAt: agentSessions.createdAt,
      updatedAt: agentSessions.updatedAt,
      lastMessageAt: agentSessions.lastMessageAt,
    })
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.lastMessageAt), desc(agentSessions.updatedAt))
    .limit(limit)
    .offset(offset)
    .all()
    .map((row) => ({
      id: row.id,
      title:
        storedConversationTitle(row.title) ||
        conversationTitle({ messages: row.messages as unknown[] }),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastMessageAt: row.lastMessageAt,
    }));
}

export function createAgentConversation(projectId: string): string {
  const { db } = serverContext();
  const timestamp = now();
  const id = newId("ses");
  db.insert(agentSessions)
    .values({
      id,
      projectId,
      systemPrompt: "",
      messages: [],
      chunks: [],
      model: "",
      title: "",
      deletedAt: 0,
      lastMessageAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    .run();
  setActiveAgentSessionId(projectId, id);
  return id;
}

export function deleteAgentConversation(projectId: string, sessionId: string): boolean {
  const { db } = serverContext();
  const existing = db
    .select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, sessionId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  if (!existing) return false;
  db.update(agentSessions)
    .set({ deletedAt: now(), updatedAt: now() })
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .run();
  const cached = sessions.get(sessionId);
  if (cached?.session.projectId === projectId) sessions.delete(sessionId);
  if (getActiveAgentSessionId(projectId) === sessionId) {
    const next = latestAgentSession(projectId)?.id;
    if (next) setActiveAgentSessionId(projectId, next);
    else clearActiveAgentSessionId(projectId);
  }
  return true;
}

export function getActiveAgentSessionId(projectId: string): string | null {
  const value = serverContext()
    .db.select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, activeAgentSessionKey(projectId)))
    .get()?.value;
  if (!value) return latestAgentSession(projectId)?.id ?? null;
  const row = serverContext()
    .db.select({ id: agentSessions.id })
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, value),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
  return row?.id ?? latestAgentSession(projectId)?.id ?? null;
}

function setActiveAgentSessionId(projectId: string, sessionId: string): void {
  const db = serverContext().db;
  db.insert(settings)
    .values({ key: activeAgentSessionKey(projectId), value: sessionId })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: sessionId },
    })
    .run();
}

function clearActiveAgentSessionId(projectId: string): void {
  serverContext()
    .db.delete(settings)
    .where(eq(settings.key, activeAgentSessionKey(projectId)))
    .run();
}

function resolveAgentSessionRow(
  projectId: string,
  sessionId?: string | null,
): AgentSessionRow | undefined {
  const db = serverContext().db;
  if (sessionId) {
    return db
      .select()
      .from(agentSessions)
      .where(
        and(
          eq(agentSessions.projectId, projectId),
          eq(agentSessions.id, sessionId),
          eq(agentSessions.deletedAt, 0),
        ),
      )
      .get();
  }
  const activeId = getActiveAgentSessionId(projectId);
  if (!activeId) return undefined;
  return db
    .select()
    .from(agentSessions)
    .where(
      and(
        eq(agentSessions.projectId, projectId),
        eq(agentSessions.id, activeId),
        eq(agentSessions.deletedAt, 0),
      ),
    )
    .get();
}

function latestAgentSession(projectId: string): AgentSessionRow | undefined {
  return serverContext()
    .db.select()
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.deletedAt, 0)))
    .orderBy(desc(agentSessions.lastMessageAt), desc(agentSessions.updatedAt))
    .get();
}

function conversationTitle(input: {
  summary?: string;
  firstUserText?: string;
  messages: unknown[];
}): string {
  const source =
    cleanTitleSource(input.summary) ||
    cleanTitleSource(input.firstUserText) ||
    cleanTitleSource(
      input.messages.find(
        (message): message is { role: string; content: string } =>
          !!message &&
          typeof message === "object" &&
          (message as { role?: unknown }).role === "user" &&
          typeof (message as { content?: unknown }).content === "string",
      )?.content,
    );
  if (!source) return DEFAULT_CONVERSATION_TITLE;
  return source.length > 28 ? `${source.slice(0, 28)}...` : source;
}

function cleanTitleSource(value: string | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function storedConversationTitle(value: string | undefined): string | undefined {
  const title = cleanTitleSource(value);
  return title && title !== DEFAULT_CONVERSATION_TITLE ? title : undefined;
}
