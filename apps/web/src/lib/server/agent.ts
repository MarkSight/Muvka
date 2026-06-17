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
  buildCoreTools,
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
  projects,
  settings,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboardAssets,
  storyboards,
  toDataRef,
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
import { inferEpisodeCaptureRef } from "./agentCapture";
import { readAgentSettings } from "./agentSettings";
import { polishProjectAssetPrompt } from "./assetPrompt";
import { serverContext } from "./context";
import { defaultModelRefForTaskType } from "./defaultModels";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { selectChapterEventsInStoryOrder } from "./novelOrdering";
import { skillSource } from "./skills";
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

/** Db-backed project state access — the agent's window onto structured state. */
function stateAccess(projectId: string): ProjectStateAccess {
  const { db, taskCenter } = serverContext();
  return {
    async read(kind, query) {
      switch (kind) {
        case "script_workspace": {
          const k = String(query?.kind ?? "skeleton");
          if (!ScriptWorkspaceKind.safeParse(k).success) {
            return {
              error:
                "script_workspace kind must be skeleton|strategy. Episode scripts are read via kind=script_episodes / script_episode.",
            };
          }
          return db
            .select()
            .from(scriptWorkspaces)
            .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, k)))
            .get();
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
          // Summary list — content is fetched per-episode to keep context light.
          return db
            .select({
              id: scriptEpisodes.id,
              episode: scriptEpisodes.episode,
              name: scriptEpisodes.name,
              extractState: scriptEpisodes.extractState,
              version: scriptEpisodes.version,
              updatedAt: scriptEpisodes.updatedAt,
            })
            .from(scriptEpisodes)
            .where(eq(scriptEpisodes.projectId, projectId))
            .orderBy(asc(scriptEpisodes.episode))
            .all();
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
          return db
            .select({ id: chapters.id, index: chapters.index, title: chapters.title })
            .from(chapters)
            .where(eq(chapters.projectId, projectId))
            .all();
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

    async write(kind, data) {
      const timestamp = now();
      switch (kind) {
        case "script_workspace": {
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
          return upsertEpisodeWorkspace(
            db,
            projectId,
            episode.id,
            k,
            String(data.content ?? ""),
            data.structured && typeof data.structured === "object"
              ? (data.structured as Record<string, unknown>)
              : undefined,
          );
        }
        case "script_episode": {
          const row = upsertScriptEpisode(db, projectId, data);
          return projectChangeResult(
            [projectChange("script_episodes", { projectId, scriptEpisodeId: row.id })],
            { ok: true, scriptEpisodeId: row.id, episode: row.episode, name: row.name },
          );
        }
        case "script_episodes": {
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
          const events = Array.isArray(data.events) ? data.events : [data];
          for (const [i, ev] of (events as Record<string, unknown>[]).entries()) {
            db.insert(chapterEvents)
              .values({
                id: newId("evt"),
                projectId,
                chapterId: String(ev.chapterId ?? ""),
                order: Number(ev.order ?? i),
                chapterTitle: String(ev.chapterTitle ?? ""),
                characters: (ev.characters as string[]) ?? [],
                coreEvent: String(ev.coreEvent ?? ""),
                mainPlotRelevance: Number(ev.mainPlotRelevance ?? 0),
                informationDensity: Number(ev.informationDensity ?? 0),
                estimatedDurationSec: Number(ev.estimatedDurationSec ?? 0),
                emotionalIntensity: Number(ev.emotionalIntensity ?? 0),
                adaptationValue: Number(ev.adaptationValue ?? 0),
                notes: String(ev.notes ?? ""),
              })
              .run();
          }
          return { ok: true, count: events.length };
        }
        case "creative_memory": {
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
          return { ok: true };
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
      const explicitModel = (input.model as string | null) ?? null;
      const task = taskCenter.create({
        projectId,
        type,
        relatedObject: (input.relatedObject as { kind: string; id: string } | null) ?? null,
        model: defaultModelRefForTaskType(db, projectId, type, explicitModel),
        description: String(input.description ?? ""),
        payload: (input.payload as Record<string, unknown>) ?? {},
      });
      return projectChangeResult([projectChange("tasks", { projectId })], {
        taskId: task.id,
        state: task.state,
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
        const inferredRef = inferEpisodeCaptureRef(block.attrs, context?.userText);
        const target =
          resolveEpisode(db, projectId, inferredRef) ??
          db
            .select()
            .from(scriptEpisodes)
            .where(eq(scriptEpisodes.projectId, projectId))
            .orderBy(desc(scriptEpisodes.updatedAt))
            .get();
        if (target) {
          captured[kind] = upsertEpisodeWorkspace(db, projectId, target.id, kind, block.content);
        }
      }
      return captured;
    },
  };
}

export function getAgentSession(
  projectId: string,
  sessionId?: string | null,
): { session: AgentSession; idle: IdleManager } {
  const persisted = resolveAgentSessionRow(projectId, sessionId);
  const resolvedSessionId = persisted?.id ?? sessionId ?? newId("ses");
  const existing = sessions.get(resolvedSessionId);
  if (existing) return existing;

  const skills = skillSource();
  const tools = new ToolRegistry();
  for (const tool of buildCoreTools()) tools.register(tool);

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
  return id;
}

export function deleteAgentConversation(projectId: string, sessionId: string): void {
  const { db } = serverContext();
  db.update(agentSessions)
    .set({ deletedAt: now(), updatedAt: now() })
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId)))
    .run();
  sessions.delete(sessionId);
  if (getActiveAgentSessionId(projectId) === sessionId) {
    const next = latestAgentSession(projectId)?.id;
    if (next) setActiveAgentSessionId(projectId, next);
    else clearActiveAgentSessionId(projectId);
  }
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
      and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, value), eq(agentSessions.deletedAt, 0)),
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
  serverContext().db.delete(settings).where(eq(settings.key, activeAgentSessionKey(projectId))).run();
}

function resolveAgentSessionRow(projectId: string, sessionId?: string | null): AgentSessionRow | undefined {
  const db = serverContext().db;
  if (sessionId) {
    return db
      .select()
      .from(agentSessions)
      .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, sessionId), eq(agentSessions.deletedAt, 0)))
      .get();
  }
  const activeId = getActiveAgentSessionId(projectId);
  if (!activeId) return undefined;
  return db
    .select()
    .from(agentSessions)
    .where(and(eq(agentSessions.projectId, projectId), eq(agentSessions.id, activeId), eq(agentSessions.deletedAt, 0)))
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
