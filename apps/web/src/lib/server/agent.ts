import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveProjectScenario } from "@/lib/server/scenarios";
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
  type DbTransaction,
  type MarkArtLandDb,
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
  StoryboardRowInputSchema,
  type TaskType,
  UNTITLED_NOVEL,
  assertTaskCreatable,
  modelKindForTask,
  newId,
  nextAvailableEpisode,
  normalizeScriptEpisodeInput,
  now,
  parseEpisodeNumber,
  parseTaggedOutputs,
  projectChange,
  projectChangeResult,
  readAssetVisualSpec,
  resolveStoryboardAssetRefs,
  storyboardRowInputToWriteRow,
} from "@markartland/shared";
import { and, asc, desc, eq, inArray, like } from "drizzle-orm";
import { z } from "zod";
import { readAgentArchiveChunk, searchAgentArchive } from "./agentArchive";
import { type EpisodeCaptureRef, inferEpisodeCaptureRef } from "./agentCapture";
import {
  clearActiveAgentSessionId as clearPersistedActiveSessionId,
  createAgentConversation as createPersistedAgentConversation,
  deleteAgentConversation as deletePersistedAgentConversation,
  persistAgentSession,
  saveAgentTranscriptRow,
  setActiveAgentSessionId as setPersistedActiveSessionId,
} from "./agentConversations";
import { readAgentSettings } from "./agentSettings";
import {
  type AgentTranscriptMessage,
  type AgentTranscriptSnapshot,
  type AgentTranscriptTurnState,
  finishAgentTranscriptTurn,
  normalizeAgentTranscript,
  type persistedAgentTranscript,
  projectAgentTranscriptEvent,
} from "./agentTranscript";
import { createApprovalContext } from "./approvalHost";
import { auditOwner } from "./audit/auditOwner";
import { auditedStateAccess } from "./audit/auditTurn";
import { serverContext } from "./context";
import { admitGenerationConsumer } from "./continuityGenerationConsumers";
import {
  createAsset,
  deleteAssets,
  deleteDerivedAssets,
  deriveAsset,
  linkEpisodeAsset,
  replaceEpisodeAssets,
  unlinkEpisodeAssets,
  updateAsset,
  updateDerivedAsset,
} from "./dataObjects/assetCommands";
import { resolveEffectiveCharacterBinding } from "./dataObjects/continuityCommands";
import {
  deleteEpisodeWorkspaces,
  deleteScriptWorkspaces,
  saveEpisodeWorkspace,
  saveScriptEpisode,
  saveScriptWorkspace,
} from "./dataObjects/documentCommands";
import {
  appendChapters,
  createCreativeMemory,
  createNovel,
  deleteChapterEvents,
  deleteChapters,
  deleteCharacterBios,
  deleteCreativeMemory,
  deleteEpisodeOutlines,
  deleteNovelMemory,
  deleteNovels,
  deleteStoryBible,
  deleteWorldbuilding,
  replaceChapterEvents,
  replaceChapters,
  replaceCharacterBios,
  replaceEpisodeOutlines,
  replaceWorldbuilding,
  updateChapter,
  updateNovel,
  upsertChapterEvents,
  upsertCharacterBio,
  upsertEpisodeOutline,
  upsertNovelMemory,
  upsertStoryBible,
  upsertWorldbuilding,
} from "./dataObjects/narrativeCommands";
import { controlRun, startProductionRun } from "./dataObjects/productionRunCommands";
import { deleteScriptEpisodes } from "./dataObjects/scriptEpisodeCommands";
import {
  deleteStoryboards,
  replaceStoryboardAssetRefs,
  unlinkStoryboardAsset,
  writeStoryboards,
} from "./dataObjects/storyboardCommands";
import {
  createTrack,
  deleteTracks,
  replaceTrackReferences,
  replaceTrackStoryboards,
  updateTrack,
} from "./dataObjects/trackCommands";
import { defaultModelRefForTaskType } from "./defaultModels";
import { createProjectFlowGuard } from "./flowGuardConfig";
import { buildRecordingLlmClient, defaultTextModelName } from "./llm";
import { deleteAssetRows, deleteDerivedAssetRows, deleteStoryboardRows } from "./mediaMutations";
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
import { requestProductionDecision, resolveProductionDecision } from "./productionDecisions";
import {
  capTaskRowsForAgentContext,
  strategyFallback,
  summarizeEpisodeRows,
} from "./projectStateContract";
import { appendClipPlanRows, parseClipPlanRows } from "./promoClipPlan";
import { autoEnqueueObjectPrompt, enqueueObjectPromptGeneration } from "./promptGeneration";
import { buildProjectAgentTurnContext } from "./promptInjectionPolicy";
import { scopedSkillSource, skillSource } from "./skills";
import {
  assetMentionCatalog,
  replaceStoryboardAssets,
  shouldReplaceStoryboardSet,
  validateAssetRefs,
  writeEpisodeStoryboardRows,
} from "./storyboardWrite";
import { resolveProjectTaskBinding } from "./taskCreationPolicy";

type LiveAgentSession = { session: AgentSession; idle: IdleManager };

/**
 * One live session per conversation, shared by every Next.js route bundle in
 * this process. Route handlers are bundled independently in production, so a
 * module-scoped Map would split POST/GET/DELETE onto different registries.
 * The persisted transcript remains the restart/cross-process recovery owner.
 */
const agentSessionGlobal = globalThis as typeof globalThis & {
  __malAgentSessions?: Map<string, LiveAgentSession>;
};
if (!agentSessionGlobal.__malAgentSessions) {
  agentSessionGlobal.__malAgentSessions = new Map();
}
const sessions = agentSessionGlobal.__malAgentSessions;

/**
 * Remote clip-script subagents may need more tool turns to inspect the
 * project state and commit one structured result. Keep this floor local to
 * background clip-plan path; other Agent sessions retain the operator's
 * configured limit.
 */
const BACKGROUND_PROMO_CLIP_MAX_TOOL_ROUNDS = 48;

/** Test seam for proving that independently evaluated route bundles converge. */
export function agentSessionRegistryIdentity(): object {
  return sessions;
}

type Db = MarkArtLandDb;
type TransactionDb = MarkArtLandDb | DbTransaction;
type ScriptEpisodeRow = typeof scriptEpisodes.$inferSelect;
type AgentSessionRow = typeof agentSessions.$inferSelect;

const activeAgentSessionKey = (projectId: string) => `agent.activeSession.${projectId}`;
const DEFAULT_CONVERSATION_TITLE = "新对话";

/** Resolve a script episode from { scriptEpisodeId | id | episode | name }. */
function resolveEpisode(
  db: TransactionDb,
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

export interface StoryboardRowRepairHint {
  row: number;
  path: string;
  message: string;
}

/**
 * Re-validate the skill-scoped storyboard contract at the host boundary and
 * project it exactly once into the loose persistence shape. Legacy
 * write_project_state callers intentionally bypass this branch.
 */
export function normalizeAgentStoryboardRows(
  rows: unknown[],
  storyboardSchemaVersion: unknown,
):
  | { ok: true; rows: Record<string, unknown>[] }
  | { ok: false; repairHints: StoryboardRowRepairHint[] } {
  if (storyboardSchemaVersion !== 1) {
    return { ok: true, rows: rows as Record<string, unknown>[] };
  }

  const normalized: Record<string, unknown>[] = [];
  const repairHints: StoryboardRowRepairHint[] = [];
  rows.forEach((row, rowIndex) => {
    const parsed = StoryboardRowInputSchema.safeParse(row);
    if (parsed.success) {
      normalized.push(storyboardRowInputToWriteRow(parsed.data));
      return;
    }
    for (const issue of parsed.error.issues) {
      const suffix = issue.path.length > 0 ? `.${issue.path.join(".")}` : "";
      repairHints.push({
        row: rowIndex,
        path: `rows.${rowIndex}${suffix}`,
        message: issue.message,
      });
    }
  });
  return repairHints.length > 0 ? { ok: false, repairHints } : { ok: true, rows: normalized };
}

function storyboardRelationRepairHints(message: string): StoryboardRowRepairHint[] {
  const match = /Storyboard row (\d+)/.exec(message);
  const row = match ? Number(match[1]) : 0;
  const field = message.includes("sceneAssetId")
    ? "sceneAssetId"
    : message.includes("character") || message.includes("binding")
      ? "characterBindings"
      : message.includes("propAssetIds")
        ? "propAssetIds"
        : message.includes("blocking")
          ? "blocking"
          : message.includes("associatedAssetsIds")
            ? "associatedAssetsIds"
            : "";
  return [
    {
      row,
      path: field ? `rows.${row}.${field}` : `rows.${row}`,
      message,
    },
  ];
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

/** Resolve Agent addressing, then delegate one script episode write to its owner. */
function saveAgentScriptEpisode(
  db: TransactionDb,
  projectId: string,
  data: Record<string, unknown>,
): ScriptEpisodeRow {
  const normalized = normalizeScriptEpisodeInput(data);
  const existing = resolveEpisode(db, projectId, { ...data, ...normalized });
  const siblings = existing
    ? []
    : db
        .select({ episode: scriptEpisodes.episode })
        .from(scriptEpisodes)
        .where(eq(scriptEpisodes.projectId, projectId))
        .all();
  const result = saveScriptEpisode(
    db,
    {
      projectId,
      actor: "agent",
      source: "agent_tool",
      operationId: newId("op"),
      expectedVersion: existing?.version,
    },
    {
      id: existing?.id ?? newId("sep"),
      episode:
        normalized.episode ??
        existing?.episode ??
        nextAvailableEpisode(siblings.map((row) => row.episode)),
      name: normalized.name || existing?.name || "",
      content: data.content !== undefined ? normalized.content : (existing?.content ?? ""),
      structured: normalized.structured ?? existing?.structured,
    },
  );
  if (!result.ok) throw new Error(result.code);
  return result.value;
}

/**
 * Resolve an existing script episode by episode number and return its DB id.
 * Returns `null` when no matching row exists. Used as `onResolveEpisode` in the
 * agent doc-stream bridge so the bridge can translate `ep#N` keys to real ids
 * without creating any rows.
 */
export function resolveEpisodeId(projectId: string, episode: number): string | null {
  const { db } = serverContext();
  const row = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episode)))
    .get();
  return row?.id ?? null;
}

/**
 * Create a minimal "skeleton" script-episode row for the given episode number
 * if one does not already exist, and return its DB id. Intended as the
 * `onEpisodeNeeded` callback in the agent doc-stream bridge so the bridge can
 * immediately emit doc-stream keys using real ids (rather than `ep#N`
 * placeholders) the moment a `<scriptItem>` opening tag appears in the stream.
 *
 * The skeleton row will be enriched with full content by `captureStructured` /
 * `write_project_state` later in the same turn.
 */
export function ensureEpisodeSkeleton(projectId: string, episode: number): string {
  const { db } = serverContext();
  const existing = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.episode, episode)))
    .get();
  if (existing) return existing.id;
  const row = saveAgentScriptEpisode(db, projectId, { episode, name: `EP${episode}` });
  return row.id;
}

/** Delegate a project-level planning workspace write to its owner. */
function saveAgentScriptWorkspace(
  db: Db,
  projectId: string,
  kind: string,
  content: string,
  structured?: Record<string, unknown>,
) {
  const current = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, kind)))
    .get();
  const nextStructured =
    kind === "clip_plan"
      ? {
          ...(current?.structured ?? {}),
          rows: appendClipPlanRows(
            parseClipPlanRows(current?.structured),
            parseClipPlanRows(structured),
          ),
        }
      : structured;
  const nextContent =
    kind === "clip_plan" && current?.content ? `${current.content}\n${content}` : content;
  const result = saveScriptWorkspace(
    db,
    {
      projectId,
      actor: "agent",
      source: "agent_tool",
      operationId: newId("op"),
      expectedVersion: current?.version,
    },
    { kind, content: nextContent, ...(nextStructured ? { structured: nextStructured } : {}) },
  );
  if (!result.ok) throw new Error(result.code);
  return projectChangeResult(result.changes, { ok: true, kind, version: result.value.version });
}

/** Delegate one episode-scoped production workspace write to its owner. */
function saveAgentEpisodeWorkspace(
  db: Db,
  projectId: string,
  scriptEpisodeId: string,
  kind: string,
  content: string,
  structured?: Record<string, unknown>,
) {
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
  const result = saveEpisodeWorkspace(
    db,
    {
      projectId,
      actor: "agent",
      source: "agent_tool",
      operationId: newId("op"),
      expectedVersion: current?.version,
    },
    { scriptEpisodeId, kind, content, structured },
  );
  if (!result.ok) throw new Error(result.code);
  return projectChangeResult(result.changes, {
    ok: true,
    kind,
    scriptEpisodeId,
    version: result.value.version,
  });
}

interface AssetRef {
  assetId: string;
  assetKind: "asset" | "derived_asset";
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

function deleteAgentScriptEpisodes(db: Db, projectId: string, ids: string[]): number {
  const result = deleteScriptEpisodes(
    db,
    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
    ids,
  );
  if (!result.ok) throw new Error(result.code);
  return result.value.count;
}

function deleteChapterRows(db: Db, projectId: string, ids: string[]): number {
  const result = deleteChapters(
    db,
    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
    ids,
  );
  if (!result.ok) throw new Error(result.code);
  return result.value.count;
}

/** Db-backed project state access — the agent's window onto structured state. */
export function stateAccess(projectId: string): ProjectStateAccess {
  const { db, taskCenter } = serverContext();
  return {
    async read(kind, query) {
      switch (kind) {
        case "agent_archive_search":
          return searchAgentArchive(db, {
            projectId,
            query: typeof query?.query === "string" ? query.query : "",
            offset: typeof query?.offset === "number" ? query.offset : undefined,
            limit: typeof query?.limit === "number" ? query.limit : undefined,
          });
        case "agent_archive_read":
          return readAgentArchiveChunk(db, {
            projectId,
            sessionId: typeof query?.sessionId === "string" ? query.sessionId : "",
            chunkIndex: typeof query?.chunkIndex === "number" ? query.chunkIndex : -1,
            maxChars: typeof query?.maxChars === "number" ? query.maxChars : undefined,
          });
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
                "script_workspace kind must be skeleton|strategy|clip_plan. Episode scripts are read via kind=script_episodes / script_episode.",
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
        case "assets": {
          const episode = resolveEpisode(db, projectId, query);
          return db
            .select()
            .from(assets)
            .where(eq(assets.projectId, projectId))
            .all()
            .map((asset) => {
              const visualSpec = readAssetVisualSpec(asset.structured);
              const aliases = visualSpec.status === "available" ? visualSpec.value.aliases : [];
              const effectiveBinding =
                episode && asset.type === "character"
                  ? resolveEffectiveCharacterBinding(
                      db,
                      {
                        projectId,
                        actor: "agent",
                        source: "agent_tool",
                        operationId: `read-binding:${episode.id}:${asset.id}`,
                      },
                      { scriptEpisodeId: episode.id, characterAssetId: asset.id },
                    )
                  : null;
              return {
                ...asset,
                aliases,
                ...(effectiveBinding === null
                  ? {}
                  : effectiveBinding.ok
                    ? { effectiveBinding: effectiveBinding.value }
                    : {
                        effectiveBinding: {
                          unavailable: true,
                          code: effectiveBinding.code,
                          message: effectiveBinding.message,
                        },
                      }),
              };
            });
        }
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
          // Full unfiltered history would grow for the project's entire life
          // (see capTaskRowsForAgentContext) — cap it to what the agent can
          // still act on: everything in flight + recent finished history.
          return capTaskRowsForAgentContext(taskCenter.list(projectId));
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
            const result = deleteNovels(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data),
            );
            if (!result.ok) return { error: result.code };
            return projectChangeResult(result.changes, { ok: true, count: result.value.count });
          }
          const rows = rowsFromData(data, "novels");
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: novels.id })
                .from(novels)
                .where(eq(novels.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                const chapterIds = tx
                  .select({ id: chapters.id })
                  .from(chapters)
                  .where(
                    and(eq(chapters.projectId, projectId), inArray(chapters.novelId, existingIds)),
                  )
                  .all()
                  .map((row) => row.id);
                if (chapterIds.length > 0)
                  tx.delete(chapterEvents)
                    .where(
                      and(
                        eq(chapterEvents.projectId, projectId),
                        inArray(chapterEvents.chapterId, chapterIds),
                      ),
                    )
                    .run();
                tx.delete(chapters)
                  .where(
                    and(eq(chapters.projectId, projectId), inArray(chapters.novelId, existingIds)),
                  )
                  .run();
                tx.delete(storyBible)
                  .where(
                    and(
                      eq(storyBible.projectId, projectId),
                      inArray(storyBible.novelId, existingIds),
                    ),
                  )
                  .run();
                tx.delete(novelMemory)
                  .where(
                    and(
                      eq(novelMemory.projectId, projectId),
                      inArray(novelMemory.novelId, existingIds),
                    ),
                  )
                  .run();
                tx.delete(novels)
                  .where(and(eq(novels.projectId, projectId), inArray(novels.id, existingIds)))
                  .run();
              }
              const ids: string[] = [];
              for (const row of rows) {
                const id = typeof row.id === "string" ? row.id : newId("nov");
                const existing = tx
                  .select()
                  .from(novels)
                  .where(and(eq(novels.projectId, projectId), eq(novels.id, id)))
                  .get();
                const values = {
                  title: String(row.title ?? existing?.title ?? UNTITLED_NOVEL),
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
                  updateNovel(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    id,
                    values,
                  );
                } else {
                  createNovel(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    { id, ...values, createdAt: timestamp },
                  );
                }
                ids.push(id);
              }
              return projectChangeResult([change("novels", projectId)], {
                ok: true,
                novelIds: ids,
              });
            });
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
              title: String(row.title ?? existing?.title ?? UNTITLED_NOVEL),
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
              updateNovel(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                values,
              );
            } else {
              createNovel(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { id, ...values, createdAt: timestamp },
              );
            }
            ids.push(id);
          }
          return projectChangeResult([change("novels", projectId)], { ok: true, novelIds: ids });
        }
        case "story_bible": {
          if (op === "delete") {
            deleteStoryBible(db, {
              projectId,
              actor: "agent",
              source: "agent_tool",
              operationId: newId("op"),
            });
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
          const bibleResult = upsertStoryBible(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            values,
          );
          if (!bibleResult.ok) return { error: bibleResult.code };
          return projectChangeResult([change("story_bible", projectId)], { ok: true });
        }
        case "novel_memory": {
          if (op === "delete") {
            deleteNovelMemory(db, {
              projectId,
              actor: "agent",
              source: "agent_tool",
              operationId: newId("op"),
            });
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
          const memoryResult = upsertNovelMemory(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            values,
          );
          if (!memoryResult.ok) return { error: memoryResult.code };
          return projectChangeResult([change("novel_memory", projectId)], { ok: true });
        }
        case "script_workspace": {
          if (op === "delete") {
            const k = typeof data.kind === "string" ? data.kind : null;
            deleteScriptWorkspaces(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              k ?? undefined,
            );
            return projectChangeResult(
              [change("script_workspace", projectId, k ? { workspaceKind: k } : {})],
              { ok: true },
            );
          }
          const k = String(data.kind ?? "");
          if (!ScriptWorkspaceKind.safeParse(k).success) {
            return {
              error:
                "script_workspace kind must be skeleton|strategy|clip_plan. Write episode scripts via kind=script_episode.",
            };
          }
          const content = String(data.content ?? "");
          const parsed = parseTaggedOutputs(content);
          const captured: Record<string, unknown> = {};
          if (parsed.storySkeleton) {
            captured.skeleton = saveAgentScriptWorkspace(
              db,
              projectId,
              "skeleton",
              parsed.storySkeleton,
            );
          }
          if (parsed.adaptationStrategy) {
            captured.strategy = saveAgentScriptWorkspace(
              db,
              projectId,
              "strategy",
              parsed.adaptationStrategy,
            );
          }
          if (Object.keys(captured).length > 0) {
            return { ok: true, routed: captured };
          }
          const structured =
            data.structured && typeof data.structured === "object"
              ? (data.structured as Record<string, unknown>)
              : undefined;
          return saveAgentScriptWorkspace(db, projectId, k, content, structured);
        }
        case "production_workspace":
        case "episode_production_workspace": {
          if (op === "delete") {
            const episode = resolveEpisode(db, projectId, data);
            if (!episode)
              return { error: "Pass scriptEpisodeId or episode to delete production workspace" };
            const k = typeof data.kind === "string" ? data.kind : null;
            deleteEpisodeWorkspaces(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              episode.id,
              k ?? undefined,
            );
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
          const workspaceResult = saveAgentEpisodeWorkspace(
            db,
            projectId,
            episode.id,
            k,
            content,
            data.structured && typeof data.structured === "object"
              ? (data.structured as Record<string, unknown>)
              : undefined,
          );
          // The `storyboard_table` workspace doc is now a human-readable Markdown
          // copy only. Structured shot rows are written exclusively via the
          // schema-validated `write_storyboard_rows` tool (Phase 3), so writing
          // this doc no longer derives or replaces any `storyboards` rows.
          return workspaceResult;
        }
        case "script_episode": {
          if (op === "delete") {
            const episode = resolveEpisode(db, projectId, data);
            if (!episode) return { error: "Script episode not found" };
            const count = deleteAgentScriptEpisodes(db, projectId, [episode.id]);
            return projectChangeResult([change("script_episodes", projectId)], { ok: true, count });
          }
          const row = saveAgentScriptEpisode(db, projectId, data);
          return projectChangeResult(
            [projectChange("script_episodes", { projectId, scriptEpisodeId: row.id })],
            { ok: true, scriptEpisodeId: row.id, episode: row.episode, name: row.name },
          );
        }
        case "script_episodes": {
          if (op === "delete") {
            const ids = idsFromData(data, ["ids", "scriptEpisodeIds", "id", "scriptEpisodeId"]);
            const count = deleteAgentScriptEpisodes(db, projectId, ids);
            return projectChangeResult([change("script_episodes", projectId)], { ok: true, count });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existing = tx
                .select({ id: scriptEpisodes.id })
                .from(scriptEpisodes)
                .where(eq(scriptEpisodes.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existing.length > 0) {
                tx.delete(episodeProductionWorkspaces)
                  .where(
                    and(
                      eq(episodeProductionWorkspaces.projectId, projectId),
                      inArray(episodeProductionWorkspaces.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.delete(scriptEpisodeAssets)
                  .where(
                    and(
                      eq(scriptEpisodeAssets.projectId, projectId),
                      inArray(scriptEpisodeAssets.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.update(storyboards)
                  .set({ scriptEpisodeId: null })
                  .where(
                    and(
                      eq(storyboards.projectId, projectId),
                      inArray(storyboards.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.update(videoTracks)
                  .set({ scriptEpisodeId: null })
                  .where(
                    and(
                      eq(videoTracks.projectId, projectId),
                      inArray(videoTracks.scriptEpisodeId, existing),
                    ),
                  )
                  .run();
                tx.delete(scriptEpisodes)
                  .where(
                    and(
                      eq(scriptEpisodes.projectId, projectId),
                      inArray(scriptEpisodes.id, existing),
                    ),
                  )
                  .run();
              }
              const episodes = Array.isArray(data.episodes) ? data.episodes : [data];
              const saved = (episodes as Record<string, unknown>[]).map((ep) =>
                saveAgentScriptEpisode(tx, projectId, ep),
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
            });
          }
          const episodes = Array.isArray(data.episodes) ? data.episodes : [data];
          const saved = (episodes as Record<string, unknown>[]).map((ep) =>
            saveAgentScriptEpisode(db, projectId, ep),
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
            const result = unlinkEpisodeAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              episode.id,
              refs.length > 0 ? refs : undefined,
            );
            if (!result.ok) return { error: result.code };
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
            const result = replaceEpisodeAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              episode.id,
              refs,
            );
            if (!result.ok) return { error: result.code };
          } else {
            for (const ref of refs) {
              const result = linkEpisodeAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { scriptEpisodeId: episode.id, ...ref },
              );
              if (!result.ok) return { error: result.code };
            }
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
            const deleted = deleteStoryboards(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult(
              [change("storyboards", projectId, { scriptEpisodeId: episode.id })],
              { ok: true, count },
            );
          }
          const rawRows = Array.isArray(data.rows) ? data.rows : [];
          if (rawRows.length === 0) return { error: "Provide rows: [...] to write storyboards" };
          const normalizedRows = normalizeAgentStoryboardRows(
            rawRows,
            data.storyboardSchemaVersion,
          );
          if (!normalizedRows.ok) {
            return {
              error: "invalid_storyboard_rows",
              code: "invalid_input",
              repairHints: normalizedRows.repairHints,
            };
          }
          const rows = normalizedRows.rows;
          // A full-set write (explicit replace, or an id-less freshly authored
          // batch) replaces the episode's storyboards atomically — no leftover
          // from a previous, longer extraction. Id-bearing rows are a targeted
          // upsert and leave siblings untouched.
          const written = writeStoryboards(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            episode,
            rows,
            shouldReplaceStoryboardSet(op, rows),
            taskCenter,
          );
          if (!written.ok) {
            return {
              error: written.code,
              message: written.message,
              repairHints: storyboardRelationRepairHints(written.message),
            };
          }
          const result = written.value;
          // First-creation injection (design gap #4): each written storyboard's
          // visual prompt is authored through the standard service so it carries
          // the storyboard technique skill, director_storyboard style section and
          // the ordered @图N reference contract — best-effort, never blocks the
          // write. Inline asset refs are already linked by writeEpisodeStoryboardRows
          // above, so the reference closure resolves. Always "regenerate" so an
          // agent-written interim prompt is replaced with a style-injected one.
          for (const storyboardId of result.storyboardIds) {
            autoEnqueueObjectPrompt(
              db,
              taskCenter,
              projectId,
              { kind: "storyboard", id: storyboardId },
              { hasPrompt: true },
            );
          }
          return projectChangeResult(
            [projectChange("storyboards", { projectId, scriptEpisodeId: episode.id })],
            {
              ok: true,
              scriptEpisodeId: result.scriptEpisodeId,
              storyboardIds: result.storyboardIds,
            },
          );
        }
        case "storyboard_assets": {
          const storyboardId = String(data.storyboardId ?? "");
          const row = storyboardId
            ? db
                .select()
                .from(storyboards)
                .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
                .get()
            : undefined;
          if (!row) return { error: `Storyboard not found: ${storyboardId}` };
          if (op === "delete" || op === "unlink") {
            const refs = toAssetRefs(data.assetIds ?? data.assets);
            if (refs.length === 0) {
              const cleared = replaceStoryboardAssetRefs(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                storyboardId,
                [],
              );
              if (!cleared.ok) return { error: cleared.code };
            } else {
              for (const ref of refs) {
                const unlinked = unlinkStoryboardAsset(
                  db,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  storyboardId,
                  ref,
                );
                if (!unlinked.ok) return { error: unlinked.code };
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
          const replaced = replaceStoryboardAssetRefs(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            storyboardId,
            refs,
          );
          if (!replaced.ok) return { error: replaced.code };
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
            const deleted = deleteTracks(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult(
              [change("video_tracks", projectId, { scriptEpisodeId: episode.id })],
              { ok: true, count },
            );
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const ids = tx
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
              if (ids.length > 0) {
                tx.delete(videoCandidates)
                  .where(
                    and(
                      eq(videoCandidates.projectId, projectId),
                      inArray(videoCandidates.trackId, ids),
                    ),
                  )
                  .run();
                tx.delete(videoTrackStoryboards)
                  .where(
                    and(
                      eq(videoTrackStoryboards.projectId, projectId),
                      inArray(videoTrackStoryboards.videoTrackId, ids),
                    ),
                  )
                  .run();
                tx.delete(videoTrackReferences)
                  .where(
                    and(
                      eq(videoTrackReferences.projectId, projectId),
                      inArray(videoTrackReferences.videoTrackId, ids),
                    ),
                  )
                  .run();
                tx.delete(videoTracks)
                  .where(and(eq(videoTracks.projectId, projectId), inArray(videoTracks.id, ids)))
                  .run();
              }
              const tracks = Array.isArray(data.tracks)
                ? (data.tracks as Record<string, unknown>[])
                : [];
              if (tracks.length === 0)
                return { error: "Provide tracks: [...] to write video tracks" };
              const newIds: string[] = [];
              for (const [i, track] of tracks.entries()) {
                const existing =
                  typeof track.id === "string"
                    ? tx
                        .select()
                        .from(videoTracks)
                        .where(
                          and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, track.id)),
                        )
                        .get()
                    : undefined;
                const id = existing?.id ?? newId("trk");
                const storyboardIds = Array.isArray(track.storyboardIds)
                  ? (track.storyboardIds as string[])
                  : typeof track.storyboardId === "string"
                    ? [track.storyboardId]
                    : [];
                const written = existing
                  ? updateTrack(
                      tx,
                      { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                      id,
                      {
                        scriptEpisodeId: episode.id,
                        ...(track.order !== undefined ? { order: Number(track.order) } : {}),
                        ...(track.prompt !== undefined ? { prompt: String(track.prompt) } : {}),
                        ...(track.durationSec !== undefined
                          ? { durationSec: Number(track.durationSec) }
                          : {}),
                      },
                    )
                  : createTrack(
                      tx,
                      { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                      {
                        id,
                        scriptEpisodeId: episode.id,
                        order: Number(track.order ?? i),
                        storyboardId: storyboardIds[0] ?? null,
                        prompt: String(track.prompt ?? ""),
                        durationSec: Number(track.durationSec ?? 5),
                        createdAt: timestamp,
                        updatedAt: timestamp,
                      },
                    );
                if (!written.ok) return { error: written.code };
                if (storyboardIds.length > 0) {
                  const related = replaceTrackStoryboards(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    id,
                    storyboardIds,
                  );
                  if (!related.ok) return { error: related.code };
                }
                newIds.push(id);
              }
              return projectChangeResult(
                [projectChange("video_tracks", { projectId, scriptEpisodeId: episode.id })],
                { ok: true, scriptEpisodeId: episode.id, trackIds: newIds },
              );
            });
          }
          const tracks = Array.isArray(data.tracks)
            ? (data.tracks as Record<string, unknown>[])
            : [];
          if (tracks.length === 0) return { error: "Provide tracks: [...] to write video tracks" };
          const newIds: string[] = [];
          for (const [i, track] of tracks.entries()) {
            const existing =
              typeof track.id === "string"
                ? db
                    .select()
                    .from(videoTracks)
                    .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, track.id)))
                    .get()
                : undefined;
            const id = existing?.id ?? newId("trk");
            const storyboardIds = Array.isArray(track.storyboardIds)
              ? (track.storyboardIds as string[])
              : typeof track.storyboardId === "string"
                ? [track.storyboardId]
                : [];
            const written = existing
              ? updateTrack(
                  db,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  id,
                  {
                    scriptEpisodeId: episode.id,
                    ...(track.order !== undefined ? { order: Number(track.order) } : {}),
                    ...(track.prompt !== undefined ? { prompt: String(track.prompt) } : {}),
                    ...(track.durationSec !== undefined
                      ? { durationSec: Number(track.durationSec) }
                      : {}),
                  },
                )
              : createTrack(
                  db,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  {
                    id,
                    scriptEpisodeId: episode.id,
                    order: Number(track.order ?? i),
                    storyboardId: storyboardIds[0] ?? null,
                    prompt: String(track.prompt ?? ""),
                    durationSec: Number(track.durationSec ?? 5),
                    createdAt: timestamp,
                    updatedAt: timestamp,
                  },
                );
            if (!written.ok) return { error: written.code };
            if (storyboardIds.length > 0) {
              const related = replaceTrackStoryboards(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                storyboardIds,
              );
              if (!related.ok) return { error: related.code };
            }
            newIds.push(id);
          }
          return projectChangeResult(
            [projectChange("video_tracks", { projectId, scriptEpisodeId: episode.id })],
            { ok: true, scriptEpisodeId: episode.id, trackIds: newIds },
          );
        }
        case "video_track_storyboards": {
          const videoTrackId = String(data.videoTrackId ?? "");
          const track = videoTrackId
            ? db
                .select()
                .from(videoTracks)
                .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
                .get()
            : undefined;
          if (!track) return { error: `Video track not found: ${videoTrackId}` };
          if (op === "delete" || op === "unlink") {
            const storyboardIds = Array.isArray(data.storyboardIds)
              ? (data.storyboardIds as string[])
              : [];
            if (storyboardIds.length === 0) {
              replaceTrackStoryboards(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                [],
              );
            } else {
              const remaining = db
                .select({ storyboardId: videoTrackStoryboards.storyboardId })
                .from(videoTrackStoryboards)
                .where(eq(videoTrackStoryboards.videoTrackId, videoTrackId))
                .orderBy(asc(videoTrackStoryboards.order))
                .all()
                .map((row) => row.storyboardId)
                .filter((id) => !storyboardIds.includes(id));
              replaceTrackStoryboards(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                remaining,
              );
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
          const storyboardIds = Array.isArray(data.storyboardIds)
            ? (data.storyboardIds as string[])
            : [];
          const related = replaceTrackStoryboards(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            videoTrackId,
            storyboardIds,
          );
          if (!related.ok) return { error: related.code };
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
            ? db
                .select()
                .from(videoTracks)
                .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, videoTrackId)))
                .get()
            : undefined;
          if (!track) return { error: `Video track not found: ${videoTrackId}` };
          if (op === "delete" || op === "unlink") {
            const refs = Array.isArray(data.references)
              ? (data.references as Record<string, unknown>[])
              : [];
            if (refs.length === 0) {
              replaceTrackReferences(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                [],
              );
            } else {
              const remaining = db
                .select()
                .from(videoTrackReferences)
                .where(eq(videoTrackReferences.videoTrackId, videoTrackId))
                .orderBy(asc(videoTrackReferences.order))
                .all()
                .filter(
                  (current) =>
                    !refs.some(
                      (ref) =>
                        ref.sourceKind === current.sourceKind && ref.sourceId === current.sourceId,
                    ),
                )
                .map((ref) => ({
                  sourceKind: ref.sourceKind,
                  sourceId: ref.sourceId,
                  role: ref.role,
                }));
              replaceTrackReferences(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                videoTrackId,
                remaining,
              );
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
          const related = replaceTrackReferences(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            videoTrackId,
            refs,
          );
          if (!related.ok) return { error: related.code };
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
            const deleted = deleteAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data, ["ids", "assetIds", "id", "assetId"]),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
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
          const createdAssets: { id: string; hasPrompt: boolean }[] = [];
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
            const prompt = rawPrompt;
            if (existing) {
              updateAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                { type, description, prompt },
              );
            } else {
              const created = createAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { id, type, name, description, prompt },
              );
              if (!created.ok) return { error: created.code };
              createdAssets.push({ id, hasPrompt: prompt.trim().length > 0 });
            }
            if (episode) {
              linkEpisodeAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { scriptEpisodeId: episode.id, assetId: id, assetKind: "asset" },
              );
            }
            ids.push(id);
          }
          // First-creation injection (design gaps #2/#3): every newly created
          // asset is authored through the standard service so its first prompt
          // carries the project style section — best-effort, never blocks the write.
          for (const created of createdAssets) {
            autoEnqueueObjectPrompt(
              db,
              taskCenter,
              projectId,
              { kind: "asset", id: created.id },
              { hasPrompt: created.hasPrompt },
            );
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
            const deleted = deleteDerivedAssets(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              idsFromData(data, ["ids", "derivedAssetIds", "id", "derivedAssetId"]),
              taskCenter,
            );
            const count = deleted.ok ? deleted.value.count : 0;
            return projectChangeResult([change("derived_assets", projectId)], { ok: true, count });
          }
          const rows = Array.isArray(data.derivedAssets)
            ? (data.derivedAssets as Record<string, unknown>[])
            : [data];
          const episode = resolveEpisode(db, projectId, data);
          const ids: string[] = [];
          const createdDerived: { id: string; hasPrompt: boolean }[] = [];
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
            const baseAsset = db
              .select()
              .from(assets)
              .where(and(eq(assets.projectId, projectId), eq(assets.id, baseAssetId)))
              .get();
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
            const prompt = rawPrompt;
            if (existing) {
              updateDerivedAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                id,
                {
                  ...(row.kind !== undefined ? { kind: String(row.kind) } : {}),
                  prompt,
                  usageScenario,
                },
              );
            } else {
              const created = deriveAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { id, baseAssetId, kind: String(row.kind ?? "other"), name, prompt, usageScenario },
              );
              if (!created.ok) return { error: created.code };
              createdDerived.push({ id, hasPrompt: prompt.trim().length > 0 });
            }
            if (episode) {
              linkEpisodeAsset(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                { scriptEpisodeId: episode.id, assetId: id, assetKind: "derived_asset" },
              );
            }
            ids.push(id);
          }
          // First-creation injection (design gap #3): newly created derived assets
          // are authored through the standard service so the first prompt carries
          // the derivative style section — best-effort, never blocks the write.
          for (const created of createdDerived) {
            autoEnqueueObjectPrompt(
              db,
              taskCenter,
              projectId,
              { kind: "derived_asset", id: created.id },
              { hasPrompt: created.hasPrompt },
            );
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
            const deleted = deleteChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              {
                ids,
                chapterId: typeof data.chapterId === "string" ? data.chapterId : undefined,
              },
            );
            if (!deleted.ok) return { error: deleted.code };
            return projectChangeResult([change("chapter_events", projectId)], {
              ok: true,
              count: deleted.value.count,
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
            const result = replaceChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { chapterId: data.chapterId },
              inputs,
            );
            if (!result.ok) return { error: result.code };
            ids = result.value;
          } else if (op === "replace") {
            const result = replaceChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              {},
              inputs,
            );
            if (!result.ok) return { error: result.code };
            ids = result.value;
          } else {
            const result = upsertChapterEvents(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              inputs,
            );
            if (!result.ok) return { error: result.code };
            ids = result.value;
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
            return db.transaction((tx) => {
              const existing = tx
                .select({ id: chapters.id })
                .from(chapters)
                .where(eq(chapters.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existing.length > 0) {
                tx.delete(chapterEvents)
                  .where(
                    and(
                      eq(chapterEvents.projectId, projectId),
                      inArray(chapterEvents.chapterId, existing),
                    ),
                  )
                  .run();
                tx.delete(chapters)
                  .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, existing)))
                  .run();
              }
              const rows = rowsFromData(data, "chapters");
              const ids: string[] = [];
              for (const [i, row] of rows.entries()) {
                const id = typeof row.id === "string" ? row.id : newId("chp");
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(chapters)
                        .where(and(eq(chapters.projectId, projectId), eq(chapters.id, row.id)))
                        .get()
                    : typeof row.index === "number" && typeof row.novelId === "string"
                      ? tx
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
                if (existing)
                  updateChapter(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    chapterId,
                    values,
                  );
                else
                  appendChapters(
                    tx,
                    { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                    values.novelId,
                    [{ id: chapterId, ...values }],
                  );
                ids.push(chapterId);
              }
              return projectChangeResult(
                ids.map((id) => change("chapters", projectId, { objectId: id })),
                { ok: true, chapterIds: ids },
              );
            });
          }
          const rows = rowsFromData(data, "chapters");
          const ids: string[] = [];
          for (const [i, row] of rows.entries()) {
            const id = typeof row.id === "string" ? row.id : newId("chp");
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(chapters)
                    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, row.id)))
                    .get()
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
            if (existing)
              updateChapter(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                chapterId,
                values,
              );
            else
              appendChapters(
                db,
                { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                values.novelId,
                [{ id: chapterId, ...values }],
              );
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
            const deleted = deleteCharacterBios(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("character_bios", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: characterBios.id })
                .from(characterBios)
                .where(eq(characterBios.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                tx.delete(characterBios)
                  .where(
                    and(
                      eq(characterBios.projectId, projectId),
                      inArray(characterBios.id, existingIds),
                    ),
                  )
                  .run();
              }
              const rows = rowsFromData(data, "bios");
              const ids: string[] = [];
              for (const row of rows) {
                const name = String(row.name ?? "").trim();
                if (!name) continue;
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(characterBios)
                        .where(
                          and(eq(characterBios.projectId, projectId), eq(characterBios.id, row.id)),
                        )
                        .get()
                    : tx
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
                upsertCharacterBio(
                  tx,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  { id, ...values },
                );
                ids.push(id);
              }
              return projectChangeResult([change("character_bios", projectId)], {
                ok: true,
                bioIds: ids,
              });
            });
          }
          const rows = rowsFromData(data, "bios");
          const ids: string[] = [];
          for (const row of rows) {
            const name = String(row.name ?? "").trim();
            if (!name) continue;
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(characterBios)
                    .where(
                      and(eq(characterBios.projectId, projectId), eq(characterBios.id, row.id)),
                    )
                    .get()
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
            upsertCharacterBio(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { id, ...values },
            );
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
            const deleted = deleteWorldbuilding(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("worldbuilding", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: worldbuilding.id })
                .from(worldbuilding)
                .where(eq(worldbuilding.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                tx.delete(worldbuilding)
                  .where(
                    and(
                      eq(worldbuilding.projectId, projectId),
                      inArray(worldbuilding.id, existingIds),
                    ),
                  )
                  .run();
              }
              const rows = rowsFromData(data, "entries");
              const ids: string[] = [];
              for (const row of rows) {
                const title = String(row.title ?? "").trim();
                if (!title) continue;
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(worldbuilding)
                        .where(
                          and(eq(worldbuilding.projectId, projectId), eq(worldbuilding.id, row.id)),
                        )
                        .get()
                    : tx
                        .select()
                        .from(worldbuilding)
                        .where(
                          and(
                            eq(worldbuilding.projectId, projectId),
                            eq(worldbuilding.title, title),
                          ),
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
                upsertWorldbuilding(
                  tx,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  { id, ...values },
                );
                ids.push(id);
              }
              return projectChangeResult([change("worldbuilding", projectId)], {
                ok: true,
                worldIds: ids,
              });
            });
          }
          const rows = rowsFromData(data, "entries");
          const ids: string[] = [];
          for (const row of rows) {
            const title = String(row.title ?? "").trim();
            if (!title) continue;
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(worldbuilding)
                    .where(
                      and(eq(worldbuilding.projectId, projectId), eq(worldbuilding.id, row.id)),
                    )
                    .get()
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
            upsertWorldbuilding(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { id, ...values },
            );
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
            const deleted = deleteEpisodeOutlines(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("episode_outlines", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          if (op === "replace") {
            return db.transaction((tx) => {
              const existingIds = tx
                .select({ id: episodeOutlines.id })
                .from(episodeOutlines)
                .where(eq(episodeOutlines.projectId, projectId))
                .all()
                .map((row) => row.id);
              if (existingIds.length > 0) {
                tx.delete(episodeOutlines)
                  .where(
                    and(
                      eq(episodeOutlines.projectId, projectId),
                      inArray(episodeOutlines.id, existingIds),
                    ),
                  )
                  .run();
              }
              const rows = rowsFromData(data, "outlines");
              const ids: string[] = [];
              for (const row of rows) {
                const episode = Number(row.episode ?? 1);
                const existing =
                  typeof row.id === "string"
                    ? tx
                        .select()
                        .from(episodeOutlines)
                        .where(
                          and(
                            eq(episodeOutlines.projectId, projectId),
                            eq(episodeOutlines.id, row.id),
                          ),
                        )
                        .get()
                    : tx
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
                upsertEpisodeOutline(
                  tx,
                  { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
                  { id, ...values },
                );
                ids.push(id);
              }
              return projectChangeResult([change("episode_outlines", projectId)], {
                ok: true,
                outlineIds: ids,
              });
            });
          }
          const rows = rowsFromData(data, "outlines");
          const ids: string[] = [];
          for (const row of rows) {
            const episode = Number(row.episode ?? 1);
            const existing =
              typeof row.id === "string"
                ? db
                    .select()
                    .from(episodeOutlines)
                    .where(
                      and(eq(episodeOutlines.projectId, projectId), eq(episodeOutlines.id, row.id)),
                    )
                    .get()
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
            upsertEpisodeOutline(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              { id, ...values },
            );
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
            const deleted = deleteCreativeMemory(
              db,
              { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
              ids,
            );
            return projectChangeResult([change("creative_memory", projectId)], {
              ok: true,
              count: deleted.ok ? deleted.value.count : 0,
            });
          }
          createCreativeMemory(
            db,
            { projectId, actor: "agent", source: "agent_tool", operationId: newId("op") },
            {
              kind: String(data.kind ?? "project_setting"),
              title: String(data.title ?? "untitled"),
              content: JSON.stringify(data),
            },
          );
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
      const policy = assertTaskCreatable({ type, entrypoint: "agent_tool" });
      if (!policy.ok) return { error: policy.error };
      const relatedObject = (input.relatedObject as { kind: string; id: string } | null) ?? null;
      const payload = (input.payload as Record<string, unknown>) ?? {};
      let continuityPayload: Record<string, unknown> = {};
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
      const continuityTarget =
        type === "asset_image_generation" && relatedObject?.kind === "asset"
          ? { kind: "asset" as const, assetId: relatedObject.id }
          : type === "derived_asset_generation" && relatedObject?.kind === "derived_asset"
            ? { kind: "derived_asset" as const, derivedAssetId: relatedObject.id }
            : type === "storyboard_image_generation" && relatedObject?.kind === "storyboard"
              ? { kind: "storyboard" as const, storyboardId: relatedObject.id }
              : type === "video_generation" && relatedObject?.kind === "video_track"
                ? { kind: "video_track" as const, videoTrackId: relatedObject.id }
                : null;
      if (
        type === "asset_image_generation" ||
        type === "derived_asset_generation" ||
        type === "storyboard_image_generation" ||
        type === "video_generation"
      ) {
        if (!continuityTarget) return { error: "continuity_unavailable" };
        const confirmed = payload.confirmation as
          | { confirmed?: unknown; actor?: unknown; reason?: unknown }
          | undefined;
        const admission = admitGenerationConsumer(db, {
          projectId,
          target: continuityTarget,
          confirmed: confirmed?.confirmed,
          actor: confirmed?.actor,
          reason: confirmed?.reason,
        });
        if (!admission.ok) return { error: admission.code };
        if (admission.value.decision !== "ready") {
          return { error: admission.value.errorCode, admission: admission.value };
        }
        if (admission.value.identityPlan) {
          continuityPayload = { assetGenerationPlan: admission.value.identityPlan };
        }
      }
      const explicitModel = (input.model as string | null) ?? null;
      const workflowBinding = resolveProjectTaskBinding(db, projectId, {
        type,
        relatedObjectKind: relatedObject?.kind,
        providerKind: modelKindForTask({
          type,
          relatedObjectKind: relatedObject?.kind,
        }),
      });
      const result = taskCenter.createOrReuseActive({
        projectId,
        type,
        relatedObject,
        model: defaultModelRefForTaskType(db, projectId, type, explicitModel, relatedObject?.kind),
        description: String(input.description ?? ""),
        payload: { ...payload, ...continuityPayload, ...workflowBinding },
      });
      return projectChangeResult([projectChange("tasks", { projectId })], {
        taskId: result.task.id,
        state: result.task.state,
        reused: result.reused,
      });
    },

    async generateObjectPrompt(input) {
      const result = enqueueObjectPromptGeneration(db, taskCenter, projectId, input);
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
        captured.storySkeleton = saveAgentScriptWorkspace(
          db,
          projectId,
          "skeleton",
          parsed.storySkeleton,
        );
      }
      if (parsed.adaptationStrategy) {
        captured.adaptationStrategy = saveAgentScriptWorkspace(
          db,
          projectId,
          "strategy",
          parsed.adaptationStrategy,
        );
      }
      if (parsed.scriptItems.length > 0) {
        const rows = parsed.scriptItems.map((item) => {
          const row = saveAgentScriptEpisode(db, projectId, {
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
      for (const { kind, block } of episodeScoped) {
        const inferredRef = inferEpisodeCaptureRef(
          block.attrs,
          context?.userText,
          context?.scriptEpisodeId,
        );
        const target = resolveCaptureEpisode(db, projectId, inferredRef);
        if (target) {
          captured[kind] = saveAgentEpisodeWorkspace(db, projectId, target.id, kind, block.content);
        }
      }

      // Storyboard shots are no longer captured from chat text. They are written
      // exclusively through the schema-validated `write_storyboard_rows` tool
      // (Phase 3 of the structured-output migration); the legacy
      // `<storyboardTable>` / `<storyboardItem>` capture path has been retired.
      return captured;
    },
  };
}

export class AgentSessionNotFoundError extends Error {
  readonly code = "agent_session_not_found";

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

  const entry = createProjectAgentSession(projectId, resolvedSessionId, persisted);
  sessions.set(entry.session.sessionId, entry);
  return entry;
}

function createProjectAgentSession(
  projectId: string,
  resolvedSessionId: string,
  persisted?: AgentSessionRow,
  writeGuard?: (kind: string, data: Record<string, unknown>, action?: string) => string | null,
  maxToolRoundsFloor?: number,
): { session: AgentSession; idle: IdleManager } {
  // Global orchestration settings + per-project model override. Both are read
  // at session start — the prompt itself stays free of them (cache stability).
  const agentSettings = readAgentSettings();
  const { db } = serverContext();
  const projectRow = db
    .select({
      projectType: projects.projectType,
      genre: projects.genre,
      artStyle: projects.artStyle,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const model = defaultTextModelName(db, projectId);

  // The scenario (projects.projectType, admin-configurable) selects the
  // agent's role prompt and skill set. The default comic_drama scenario keeps
  // rolePrompt null and an empty skill filter, so scopedSkillSource returns
  // the source itself and the frozen prompt (and prefix cache) stays
  // byte-for-byte unchanged.
  const scenario = resolveProjectScenario(db, projectRow?.projectType);
  const skills = scopedSkillSource(skillSource(), scenario.skills);
  const tools = buildAgentToolRegistry(skills);

  // C-04: Register production tools that call into the E command layer.
  // These are available to the agent for production workflow operations.
  tools.register({
    name: "create_run",
    description:
      "Start a new production run for the current project. The run tracks plan, deliverables, budget, events and decisions through its lifecycle. Returns the run id.",
    parameters: z.object({
      planId: z.string(),
      planRevision: z.number().int().nonnegative(),
      deliverableIds: z.array(z.string()).default([]),
      executionMode: z.enum(["auto", "preview", "interactive"]).default("interactive"),
      requestId: z.string().optional(),
    }),
    execute: async (args, ctx) => {
      const { db } = serverContext();
      const projectId = ctx.projectId;
      const result = startProductionRun(
        db,
        {
          projectId,
          actor: "agent",
          source: "agent_tool",
          operationId: `op-${Date.now()}`,
        },
        {
          projectId,
          planRef: { planId: args.planId, revision: args.planRevision },
          deliverableIds: args.deliverableIds,
          executionMode: args.executionMode,
          actor: "agent",
          requestId: args.requestId ?? `agent:${ctx.sessionId}:${Date.now()}`,
        },
      );
      if (!result.ok) return { error: result.code, details: result.details };
      return { runId: result.value.run.id, status: result.value.run.status, reused: result.reused };
    },
  });

  tools.register({
    name: "submit_action",
    description:
      "Submit a control action to a production run: pause, resume, or cancel. Requires explicit user approval for destructive actions.",
    parameters: z.object({
      runId: z.string(),
      action: z.enum(["pause", "resume", "cancel"]),
      reason: z.string().optional(),
    }),
    approval: {
      required: (args) => (args as { action?: string }).action === "cancel",
      policyVersion: "production-control-v1",
    },
    execute: async (args) => {
      const { db } = serverContext();
      const result = controlRun(
        db,
        {
          projectId: "",
          actor: "user",
          source: "agent_tool",
          operationId: `op-${Date.now()}`,
        },
        {
          runId: args.runId,
          action: args.action,
          reason: args.reason ?? null,
          actor: "agent",
        },
      );
      if (!result.ok) return { error: result.code, details: result.details };
      return { runId: result.value.run.id, status: result.value.run.status };
    },
  });

  tools.register({
    name: "resolve_decision",
    description:
      "Resolve a pending production decision. The decision is answered by the authenticated user; the agent cannot fabricate an answer. Call this only after the user has explicitly stated their choice.",
    parameters: z.object({
      runId: z.string(),
      decisionId: z.string(),
      answer: z.object({
        selected: z.string(),
        answeredBy: z.string(),
        note: z.string().optional(),
      }),
      displayedSnapshotHash: z.string(),
    }),
    execute: async (args, ctx) => {
      const { db } = serverContext();
      const result = resolveProductionDecision(
        db,
        {
          projectId: ctx.projectId,
          actor: "user",
          source: "agent_tool",
          operationId: `op-${Date.now()}`,
        },
        {
          runId: args.runId,
          decisionId: args.decisionId,
          answer: args.answer,
          displayedSnapshotHash: args.displayedSnapshotHash,
        },
      );
      if (!result.ok) return { error: result.code, details: result.details };
      return { decisionId: result.value.decision.decisionId, status: result.value.decision.status };
    },
  });

  // The prompt is frozen here — project titles, styles, and model choices are
  // deliberately NOT part of it (cache stability).
  const prompt = new FrozenPrompt({
    rolePrompt: scenario.rolePrompt ?? DEFAULT_ROLE_PROMPT,
    basePrompt: DEFAULT_BASE_PROMPT,
    skillsIndex: skills.index(),
  });
  const chunkDir = dataPath("projects", projectId, "chunks");
  const baseState = auditedStateAccess(auditOwner, stateAccess(projectId));
  const guardedState: ProjectStateAccess = writeGuard
    ? {
        ...baseState,
        write: async (kind, data, action) => {
          const error = writeGuard(kind, data, action);
          if (error) return { error };
          return baseState.write(kind, data, action);
        },
        // Background generation must commit through its guarded tools. It must
        // never persist a second copy through legacy tagged-text capture.
        captureStructured: undefined,
      }
    : baseState;
  const session = new AgentSession({
    sessionId: resolvedSessionId,
    projectId,
    prompt,
    llm: buildRecordingLlmClient(db, projectId, "agent_chat"),
    tools,
    skills,
    // Audited so every system-state read/write the agent performs lands on the
    // active turn's trace (attributed via the ambient AsyncLocalStorage trace).
    state: guardedState,
    model,
    resolveModel: () => defaultTextModelName(serverContext().db, projectId),
    subagentModel: agentSettings.subagentModel ?? undefined,
    compressionThreshold: agentSettings.compressionThreshold,
    keepRecent: agentSettings.keepRecent,
    maxToolRounds: Math.max(agentSettings.maxToolRounds, maxToolRoundsFloor ?? 0),
    // Some remote providers pause between streamed reasoning chunks. Keep the
    // hard request ceiling while allowing a longer activity gap for this app.
    llmIdleTimeoutMs: 120_000,
    flowGuard: createProjectFlowGuard(db, {
      projectType: projectRow?.projectType,
      genre: projectRow?.genre,
      artStyle: projectRow?.artStyle,
    }),
    approval: createApprovalContext(db),
    // Phase 1.5: Pass scenario workflow model for scenario-aware Agent routing.
    // For comic_drama, the model has empty stageGraph/capabilityBindings so
    // the builtin routing logic is used (behavior unchanged).
    scenarioModel: {
      objectGraph: scenario.objectGraph,
      stageGraph: scenario.stageGraph,
      capabilityBindings: scenario.capabilityBindings,
      reviewGates: scenario.reviewGates,
    },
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
  return { session, idle };
}

export async function executeApprovedAgentTool(input: {
  projectId: string;
  sessionId: string;
  turnId: string;
  toolCallId: string;
  credential: import("@markartland/agent").ToolApprovalCredential;
}): Promise<unknown> {
  const { session } = getAgentSession(input.projectId, input.sessionId);
  return session.executeApprovedTool(input.toolCallId, input.turnId, input.credential);
}

export function recordAgentApprovalDecision(
  projectId: string,
  credential: import("@markartland/agent").ToolApprovalCredential,
  options: {
    finish?: boolean;
    finishState?: Exclude<AgentTranscriptTurnState, "running" | "waiting_input">;
    finishError?: string;
  } = {},
): void {
  const snapshot = loadAgentTranscript(projectId, credential.sessionId);
  const withDecision = projectAgentTranscriptEvent(snapshot, {
    type: "approval",
    approval: {
      requestId: credential.requestId,
      status: credential.status,
      projectId: credential.projectId,
      sessionId: credential.sessionId,
      turnId: credential.turnId,
      toolCallId: credential.toolCallId,
      toolName: credential.toolName,
      expiresAt: credential.expiresAt,
      reason: credential.status === "approved" ? "approved_and_consumed" : "denied_by_user",
    },
  });
  saveAgentTranscript(
    projectId,
    credential.sessionId,
    options.finish === false
      ? withDecision
      : finishAgentTranscriptTurn(withDecision, {
          state: options.finishState ?? "completed",
          finishedAt: now(),
          ...(options.finishError ? { error: options.finishError } : {}),
        }),
  );
}

export async function runBackgroundAgentSkill(input: {
  projectId: string;
  taskId: string;
  skill: string;
  task: string;
  signal: AbortSignal;
  episodeId?: string;
  workflowTarget?: { kind: string; id?: string };
  writeGuard: (kind: string, data: Record<string, unknown>, action?: string) => string | null;
}): Promise<string> {
  const { db } = serverContext();
  const maxToolRoundsFloor =
    input.skill === "promo-clip-plan" ? BACKGROUND_PROMO_CLIP_MAX_TOOL_ROUNDS : undefined;
  const { session } = createProjectAgentSession(
    input.projectId,
    `background-${input.taskId}`,
    undefined,
    input.writeGuard,
    maxToolRoundsFloor,
  );
  return session.send(`/${input.skill} ${input.task}`, {
    signal: input.signal,
    hostRoutedSkill: true,
    context: buildProjectAgentTurnContext(db, input.projectId, {
      stage: input.episodeId ? "production" : "script",
      activeTab: input.skill,
      ...(input.episodeId ? { scriptEpisodeId: input.episodeId } : {}),
    }),
    ...(input.episodeId
      ? { surface: input.workflowTarget ? ("production" as const) : ("script" as const) }
      : {}),
    ...(input.workflowTarget ? { target: input.workflowTarget } : {}),
    ...(input.episodeId ? { scriptEpisodeId: input.episodeId } : {}),
  });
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
  persistAgentSession(projectId, { ...session.serialize(), sessionId: session.sessionId }, options);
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
  saveAgentTranscriptRow(projectId, sessionId, snapshot);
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
  return createPersistedAgentConversation(projectId);
}

export function deleteAgentConversation(projectId: string, sessionId: string): boolean {
  const deleted = deletePersistedAgentConversation(projectId, sessionId);
  if (!deleted) return false;
  const cached = sessions.get(sessionId);
  if (cached?.session.projectId === projectId) sessions.delete(sessionId);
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
  setPersistedActiveSessionId(projectId, sessionId);
}

function clearActiveAgentSessionId(projectId: string): void {
  clearPersistedActiveSessionId(projectId);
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
