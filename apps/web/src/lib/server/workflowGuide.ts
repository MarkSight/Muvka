import {
  assets,
  chapterEvents,
  chapters,
  scriptEpisodes,
  settings,
  storyboards,
  tasks,
  videoTracks,
} from "@markartland/db";
import type { MarkArtLandDb } from "@markartland/db";
import {
  type WORKFLOW_ANCHOR_OBJECT_KINDS,
  WORKFLOW_SEARCH_GROUP_LIMIT,
  WORKFLOW_TODO_KINDS,
  WORKFLOW_TODO_SAMPLE_LIMIT,
  type WorkflowAnchor,
  type WorkflowSearchItem,
  type WorkflowSearchResult,
  type WorkflowSession,
  WorkflowSessionSchema,
  type WorkflowTodoItem,
  type WorkflowTodoKind,
  type WorkflowTodoResult,
  type WorkflowTrackMode,
} from "@markartland/shared";
import { and, eq, like, or } from "drizzle-orm";

export const WORKFLOW_SESSION_KEY_PREFIX = "workflow_guide:";

const emptySession = (): WorkflowSession => ({ anchor: null, trackModeByEpisode: {} });

export function workflowSessionKey(projectId: string): string {
  return `${WORKFLOW_SESSION_KEY_PREFIX}${projectId}`;
}

export function readWorkflowSession(db: MarkArtLandDb, projectId: string): WorkflowSession {
  const row = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, workflowSessionKey(projectId)))
    .get();
  if (!row) return emptySession();
  try {
    const parsed = WorkflowSessionSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : emptySession();
  } catch {
    return emptySession();
  }
}

export function writeWorkflowSession(
  db: MarkArtLandDb,
  projectId: string,
  patch: Partial<WorkflowSession>,
): WorkflowSession {
  const current = readWorkflowSession(db, projectId);
  const nextInput: WorkflowSession = {
    anchor: patch.anchor === undefined ? current.anchor : patch.anchor,
    trackModeByEpisode: patch.trackModeByEpisode
      ? { ...current.trackModeByEpisode, ...patch.trackModeByEpisode }
      : current.trackModeByEpisode,
  };
  const parsed = WorkflowSessionSchema.parse(nextInput);
  const next =
    parsed.anchor && current.anchor && parsed.anchor.updatedAt < current.anchor.updatedAt
      ? { ...parsed, anchor: current.anchor }
      : parsed;
  db.insert(settings)
    .values({ key: workflowSessionKey(projectId), value: JSON.stringify(next) })
    .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(next) } })
    .run();
  return next;
}

function routeFor(stageId: string, objectId: string, objectKind: string): string {
  const params = new URLSearchParams({ objectId, objectKind });
  return `/p/:projectId/${stageId}?${params.toString()}`;
}

function sample(
  id: string,
  stageId: string,
  objectKind: string,
  label?: string,
): { id: string; route: string; label?: string } {
  return { id, route: routeFor(stageId, id, objectKind), ...(label ? { label } : {}) };
}

function chapterLabel(row: { index: number; title: string }): string {
  return row.title ? `#${row.index + 1} ${row.title}` : `#${row.index + 1}`;
}

function episodeLabel(row: { episode: number; name: string }): string {
  return row.name ? `EP${row.episode} · ${row.name}` : `EP${row.episode}`;
}

function todoItem(
  kind: WorkflowTodoKind,
  samples: Array<{ id: string; route: string }>,
  options: Partial<WorkflowTodoItem> = {},
): WorkflowTodoItem {
  return {
    kind,
    count: options.count ?? samples.length,
    sample: samples.slice(0, WORKFLOW_TODO_SAMPLE_LIMIT),
    suppressedByTrackMode: false,
    suppressedCount: 0,
    ...options,
  };
}

export function computeWorkflowTodo(
  db: MarkArtLandDb,
  projectId: string,
  trackModeByEpisode: Record<string, WorkflowTrackMode> = {},
): WorkflowTodoResult {
  const projectChapters = db
    .select({ id: chapters.id, index: chapters.index, title: chapters.title })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .all();
  const events = db
    .select({ chapterId: chapterEvents.chapterId })
    .from(chapterEvents)
    .where(eq(chapterEvents.projectId, projectId))
    .all();
  const eventChapterIds = new Set(events.map((row) => row.chapterId));
  const missingEvents = projectChapters
    .filter((row) => !eventChapterIds.has(row.id))
    .map((row) => sample(row.id, "novel", "chapter", chapterLabel(row)));

  const episodes = db
    .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode, name: scriptEpisodes.name })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const episodeById = new Map(episodes.map((row) => [row.id, row]));
  const storyboardRows = db
    .select({
      id: storyboards.id,
      scriptEpisodeId: storyboards.scriptEpisodeId,
      imagePath: storyboards.imagePath,
      generationState: storyboards.generationState,
      episode: storyboards.episode,
      sceneNo: storyboards.sceneNo,
      order: storyboards.order,
    })
    .from(storyboards)
    .where(eq(storyboards.projectId, projectId))
    .all();
  const storyboardEpisodeIds = new Set(
    storyboardRows.map((row) => row.scriptEpisodeId).filter((id): id is string => Boolean(id)),
  );
  const missingStoryboards = episodes
    .filter((row) => !storyboardEpisodeIds.has(row.id))
    .map((row) => sample(row.id, "script", "script_episode", episodeLabel(row)));
  const fastEpisodeIds = new Set(
    episodes.filter((row) => trackModeByEpisode[row.id] === "fast").map((row) => row.id),
  );
  const suppressedMissingStoryboards = episodes.filter(
    (row) => !storyboardEpisodeIds.has(row.id) && fastEpisodeIds.has(row.id),
  );
  const visibleMissingStoryboards = missingStoryboards.filter((row) => !fastEpisodeIds.has(row.id));

  const missingImages = storyboardRows
    .filter((row) => !row.imagePath && row.generationState !== "processing")
    .map((row) =>
      sample(
        row.id,
        "production",
        "storyboard",
        `EP${row.episode} · ${row.sceneNo}-${row.order + 1}`,
      ),
    );
  const failedStoryboards = storyboardRows
    .filter((row) => row.generationState === "failed")
    .map((row) =>
      sample(
        row.id,
        "production",
        "storyboard",
        `EP${row.episode} · ${row.sceneNo}-${row.order + 1}`,
      ),
    );

  const tracks = db
    .select({
      id: videoTracks.id,
      selectedCandidateId: videoTracks.selectedCandidateId,
      state: videoTracks.state,
      scriptEpisodeId: videoTracks.scriptEpisodeId,
      order: videoTracks.order,
    })
    .from(videoTracks)
    .where(eq(videoTracks.projectId, projectId))
    .all();
  const trackLabel = (row: { scriptEpisodeId: string | null; order: number }): string => {
    const episode = row.scriptEpisodeId ? episodeById.get(row.scriptEpisodeId) : undefined;
    return episode ? `EP${episode.episode} · #${row.order + 1}` : `#${row.order + 1}`;
  };
  const missingCandidates = tracks
    .filter((row) => !row.selectedCandidateId)
    .map((row) => sample(row.id, "production", "video_track", trackLabel(row)));
  const failedTracks = tracks
    .filter((row) => row.state === "failed")
    .map((row) => sample(row.id, "production", "video_track", trackLabel(row)));

  const kinds: WorkflowTodoItem[] = [
    todoItem("chapter_events_missing", missingEvents),
    todoItem("script_episode_storyboards_missing", missingStoryboards, {
      count: missingStoryboards.length,
      suppressedByTrackMode: suppressedMissingStoryboards.length > 0,
      suppressedCount: suppressedMissingStoryboards.length,
      sample: visibleMissingStoryboards.slice(0, WORKFLOW_TODO_SAMPLE_LIMIT),
    }),
    todoItem("storyboard_image_missing", missingImages),
    todoItem("storyboard_generation_failed", failedStoryboards),
    todoItem("video_track_candidate_missing", missingCandidates),
    todoItem("video_track_generation_failed", failedTracks),
    todoItem(
      "script_episodes_missing",
      projectChapters.length > 0 && episodes.length === 0
        ? projectChapters.map((row) => sample(row.id, "script", "chapter", chapterLabel(row)))
        : [],
    ),
  ];

  // D-007: an explicit onboarding stage — an empty project is "not started",
  // never "all caught up". Items suppressed by the track mode are not
  // actionable: a project whose only remaining work is suppressed is
  // "no_pending", not "completed".
  const hasContent =
    projectChapters.length > 0 ||
    episodes.length > 0 ||
    storyboardRows.length > 0 ||
    tracks.length > 0;
  const visiblePendingCount = kinds.reduce(
    (sum, item) => sum + (item.count - item.suppressedCount),
    0,
  );
  const suppressedCount = kinds.reduce((sum, item) => sum + item.suppressedCount, 0);
  const stage: WorkflowTodoResult["stage"] = !hasContent
    ? "not_started"
    : visiblePendingCount > 0
      ? "in_progress"
      : suppressedCount > 0
        ? "no_pending"
        : "completed";
  return { kinds, stage };
}

function searchItem(
  id: string,
  route: string,
  title: string,
  subtitle: string,
  updatedAt?: number,
): WorkflowSearchItem {
  return { id, route, title, subtitle, ...(updatedAt === undefined ? {} : { updatedAt }) };
}

function searchGroup(
  kind: (typeof WORKFLOW_ANCHOR_OBJECT_KINDS)[number],
  items: WorkflowSearchItem[],
): WorkflowSearchResult {
  const sorted = [...items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return {
    kind,
    items: sorted.slice(0, WORKFLOW_SEARCH_GROUP_LIMIT),
    truncated: sorted.length > WORKFLOW_SEARCH_GROUP_LIMIT,
  };
}

export function searchWorkflowObjects(
  db: MarkArtLandDb,
  projectId: string,
  query: string,
): WorkflowSearchResult[] {
  const normalized = query.trim();
  if (normalized.length < 2) return [];
  const pattern = `%${normalized}%`;
  const groups: WorkflowSearchResult[] = [];

  const chapterRows = db
    .select({ id: chapters.id, title: chapters.title, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), like(chapters.title, pattern)))
    .all();
  groups.push(
    searchGroup(
      "chapter",
      chapterRows.map((row) =>
        searchItem(
          row.id,
          routeFor("novel", row.id, "chapter"),
          row.title,
          `Chapter ${row.index}`,
          0,
        ),
      ),
    ),
  );

  const episodeRows = db
    .select({
      id: scriptEpisodes.id,
      name: scriptEpisodes.name,
      episode: scriptEpisodes.episode,
      updatedAt: scriptEpisodes.updatedAt,
    })
    .from(scriptEpisodes)
    .where(
      and(
        eq(scriptEpisodes.projectId, projectId),
        or(like(scriptEpisodes.name, pattern), like(scriptEpisodes.content, pattern)),
      ),
    )
    .all();
  groups.push(
    searchGroup(
      "script_episode",
      episodeRows.map((row) =>
        searchItem(
          row.id,
          routeFor("script", row.id, "script_episode"),
          row.name || `Episode ${row.episode}`,
          "Episode script",
          row.updatedAt,
        ),
      ),
    ),
  );

  const storyboardRows = db
    .select({
      id: storyboards.id,
      visualPrompt: storyboards.visualPrompt,
      subtitle: storyboards.subtitle,
      updatedAt: storyboards.updatedAt,
    })
    .from(storyboards)
    .where(
      and(
        eq(storyboards.projectId, projectId),
        or(like(storyboards.visualPrompt, pattern), like(storyboards.subtitle, pattern)),
      ),
    )
    .all();
  groups.push(
    searchGroup(
      "storyboard",
      storyboardRows.map((row) =>
        searchItem(
          row.id,
          routeFor("production", row.id, "storyboard"),
          row.visualPrompt || row.subtitle || row.id,
          row.subtitle,
          row.updatedAt,
        ),
      ),
    ),
  );

  const trackRows = db
    .select({ id: videoTracks.id, prompt: videoTracks.prompt, updatedAt: videoTracks.updatedAt })
    .from(videoTracks)
    .where(and(eq(videoTracks.projectId, projectId), like(videoTracks.prompt, pattern)))
    .all();
  groups.push(
    searchGroup(
      "video_track",
      trackRows.map((row) =>
        searchItem(
          row.id,
          routeFor("production", row.id, "video_track"),
          row.prompt || row.id,
          "Video track",
          row.updatedAt,
        ),
      ),
    ),
  );

  const assetRows = db
    .select({ id: assets.id, name: assets.name, type: assets.type, updatedAt: assets.updatedAt })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), like(assets.name, pattern)))
    .all();
  groups.push(
    searchGroup(
      "asset",
      assetRows.map((row) =>
        searchItem(row.id, routeFor("assets", row.id, "asset"), row.name, row.type, row.updatedAt),
      ),
    ),
  );

  const taskRows = db
    .select({
      id: tasks.id,
      description: tasks.description,
      type: tasks.type,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, projectId),
        or(like(tasks.description, pattern), like(tasks.type, pattern)),
      ),
    )
    .all();
  groups.push(
    searchGroup(
      "task",
      taskRows.map((row) =>
        searchItem(
          row.id,
          routeFor("tasks", row.id, "task"),
          row.description || row.type,
          row.type,
          row.createdAt,
        ),
      ),
    ),
  );
  return groups.filter((group) => group.items.length > 0 || group.truncated);
}

export function workflowAnchorTargetExists(
  db: MarkArtLandDb,
  projectId: string,
  anchor: WorkflowAnchor,
): boolean {
  switch (anchor.objectKind) {
    case "chapter":
      return Boolean(
        db
          .select({ id: chapters.id })
          .from(chapters)
          .where(and(eq(chapters.id, anchor.objectId), eq(chapters.projectId, projectId)))
          .get(),
      );
    case "script_episode":
      return Boolean(
        db
          .select({ id: scriptEpisodes.id })
          .from(scriptEpisodes)
          .where(
            and(eq(scriptEpisodes.id, anchor.objectId), eq(scriptEpisodes.projectId, projectId)),
          )
          .get(),
      );
    case "storyboard":
      return Boolean(
        db
          .select({ id: storyboards.id })
          .from(storyboards)
          .where(and(eq(storyboards.id, anchor.objectId), eq(storyboards.projectId, projectId)))
          .get(),
      );
    case "video_track":
      return Boolean(
        db
          .select({ id: videoTracks.id })
          .from(videoTracks)
          .where(and(eq(videoTracks.id, anchor.objectId), eq(videoTracks.projectId, projectId)))
          .get(),
      );
    case "asset":
      return Boolean(
        db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.id, anchor.objectId), eq(assets.projectId, projectId)))
          .get(),
      );
    case "task":
      return Boolean(
        db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.id, anchor.objectId), eq(tasks.projectId, projectId)))
          .get(),
      );
    default:
      return false;
  }
}

export function workflowAnchorDescription(
  db: MarkArtLandDb,
  projectId: string,
  anchor: WorkflowAnchor,
): string {
  const fallback = `${anchor.objectKind} · ${anchor.objectId}`;
  switch (anchor.objectKind) {
    case "chapter":
      return (
        db
          .select({ title: chapters.title })
          .from(chapters)
          .where(and(eq(chapters.id, anchor.objectId), eq(chapters.projectId, projectId)))
          .get()?.title ?? fallback
      );
    case "script_episode":
      return (
        db
          .select({ name: scriptEpisodes.name })
          .from(scriptEpisodes)
          .where(
            and(eq(scriptEpisodes.id, anchor.objectId), eq(scriptEpisodes.projectId, projectId)),
          )
          .get()?.name || fallback
      );
    case "storyboard": {
      const row = db
        .select({ visualPrompt: storyboards.visualPrompt, subtitle: storyboards.subtitle })
        .from(storyboards)
        .where(and(eq(storyboards.id, anchor.objectId), eq(storyboards.projectId, projectId)))
        .get();
      return row?.visualPrompt || row?.subtitle || fallback;
    }
    case "video_track":
      return (
        db
          .select({ prompt: videoTracks.prompt })
          .from(videoTracks)
          .where(and(eq(videoTracks.id, anchor.objectId), eq(videoTracks.projectId, projectId)))
          .get()?.prompt || fallback
      );
    case "asset":
      return (
        db
          .select({ name: assets.name })
          .from(assets)
          .where(and(eq(assets.id, anchor.objectId), eq(assets.projectId, projectId)))
          .get()?.name ?? fallback
      );
    case "task":
      return (
        db
          .select({ description: tasks.description })
          .from(tasks)
          .where(and(eq(tasks.id, anchor.objectId), eq(tasks.projectId, projectId)))
          .get()?.description || fallback
      );
    default:
      return fallback;
  }
}

export function normalizeWorkflowSession(input: unknown): WorkflowSession {
  const parsed = WorkflowSessionSchema.safeParse(input);
  return parsed.success ? parsed.data : emptySession();
}
