/**
 * 项目工作流引导的服务端实现：导航锚点会话、确定性待办聚合、命令面板搜索与锚点可定位校验。
 *
 * 数据通道：`useWorkflowAnchor` / `WorkflowTodoPanel` / 命令面板 → 项目工作流路由
 * （`/workflow/session`、`/workflow/todo`、`/workflow/search`）→ 本模块 → `settings` 表与各业务表。
 * 边界：只写 `settings` 里的一行会话，不创建任务、不改业务行；鉴权由调用方 route 的 `requireProject` 负责。
 * 不变量：
 *   1. 会话缺失、JSON 损坏或 schema 不通过都退回空会话，不抛错，也不迁移旧锚点；
 *   2. 锚点按 `updatedAt` 单调，比已存锚点更旧的写入被丢弃，避免防抖写乱序把旧位置写回去；
 *   3. 每类待办固定产出一条且顺序与 `WORKFLOW_TODO_KINDS` 一致（{@link computeWorkflowTodo}）。
 */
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

/** `settings` 表里工作流会话的键前缀；完整键是前缀加项目 ID，一个项目占一行。 */
export const WORKFLOW_SESSION_KEY_PREFIX = "workflow_guide:";

/** 新建空会话；每次调用都返回新对象，调用方改动不会互相影响。 */
const emptySession = (): WorkflowSession => ({ anchor: null, trackModeByEpisode: {} });

/** 项目会话在 `settings` 表里的键。 */
export function workflowSessionKey(projectId: string): string {
  return `${WORKFLOW_SESSION_KEY_PREFIX}${projectId}`;
}

/**
 * 读项目会话。
 *
 * 行不存在、`value` 不是合法 JSON 或 schema 不通过时一律返回空会话，不抛错：工作流引导
 * 是辅助功能，读不到就当用户还没定位过，界面不因此报错。损坏的值也不会被这里清掉。
 */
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

/**
 * 合并写入项目会话，返回落库后的值。
 *
 * `patch` 是部分更新：`anchor` 为 `undefined` 时保留原锚点（传 `null` 才是清空），
 * `trackModeByEpisode` 按分集键合并而不是整体替换，所以只发一集的改动不会抹掉其他集。
 * 写入前比对 `updatedAt`，比已存锚点更旧的锚点被丢弃、改回已存值，防止乱序到达的写覆盖新位置。
 */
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

/** 拼阶段路由；`/p/:projectId` 是模板，由前端替换成真实项目 ID 后再跳转。 */
function routeFor(stageId: string, objectId: string, objectKind: string): string {
  const params = new URLSearchParams({ objectId, objectKind });
  return `/p/:projectId/${stageId}?${params.toString()}`;
}

/** 造一条待办样本；`label` 为空时不写该键，前端缺省退回显示 `id`。 */
function sample(
  id: string,
  stageId: string,
  objectKind: string,
  label?: string,
): { id: string; route: string; label?: string } {
  return { id, route: routeFor(stageId, id, objectKind), ...(label ? { label } : {}) };
}

/** 章节样本标签；`index` 是库内 0 起序号，展示时加一。 */
function chapterLabel(row: { index: number; title: string }): string {
  return row.title ? `#${row.index + 1} ${row.title}` : `#${row.index + 1}`;
}

/** 分集样本标签；名称为空时只留 `EP<n>`，集号取自库内 `episode` 字段。 */
function episodeLabel(row: { episode: number; name: string }): string {
  return row.name ? `EP${row.episode} · ${row.name}` : `EP${row.episode}`;
}

/**
 * 造一类待办的默认形状：`count` 默认等于样本数、`suppressedByTrackMode` 默认 false。
 * `options` 展开在最后，会覆盖前面的默认值——{@link computeWorkflowTodo} 用它传全量 `count`
 * 和已剔除被隐藏条目的样本。
 */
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

/**
 * 按项目当前数据算出七类待办与整体阶段，供「下一步」面板使用。
 *
 * 只读业务表，不写库。除 `script_episode_storyboards_missing` 外每类都把全部未完成对象算进 `count`；
 * 缺分镜这类会被 `fast` 模式的集压掉一部分，被压掉的条数记在 `suppressedCount`，界面按
 * `count - suppressedCount` 显示可见待办数。
 */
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
  // `fast` 模式只压掉「缺分镜」这一类：快捷流程本就不要求每集先出分镜表，
  // 其余几类（缺事件、缺图、生成失败）在快慢两种模式下都要处理，不能隐藏。
  const fastEpisodeIds = new Set(
    episodes.filter((row) => trackModeByEpisode[row.id] === "fast").map((row) => row.id),
  );
  const suppressedMissingStoryboards = episodes.filter(
    (row) => !storyboardEpisodeIds.has(row.id) && fastEpisodeIds.has(row.id),
  );
  const visibleMissingStoryboards = missingStoryboards.filter((row) => !fastEpisodeIds.has(row.id));

  // 正在生成的（`processing`）不算缺失，否则图片还在路上时面板就会一直催。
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

  // 空项目要单列 `not_started`：显示成「全部完成」会让新项目看不到创建/导入入口。
  // 被 `fast` 模式压掉的条目当前不可操作，只剩这类条目时算 `no_pending`，不算 `completed`。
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

/** 造一条搜索命中；`updatedAt` 缺失时不写该键，排序时按 0 处理。 */
function searchItem(
  id: string,
  route: string,
  title: string,
  subtitle: string,
  updatedAt?: number,
): WorkflowSearchItem {
  return { id, route, title, subtitle, ...(updatedAt === undefined ? {} : { updatedAt }) };
}

/**
 * 一组命中按 `updatedAt` 倒序排出前 `WORKFLOW_SEARCH_GROUP_LIMIT` 条。
 * 超出上限只置 `truncated`，命令面板据此在分组标题后加省略号，不继续回传——搜索是导航入口，
 * 不是全量列表。
 */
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

/**
 * 命令面板搜索：按对象类型分别查询并返回命中的分组。
 *
 * 查询串 trim 后不足 2 个字符直接返回空数组（与命令面板的 `MIN_QUERY_LENGTH` 同口径），
 * 避免单字查询扫全表；匹配是 `LIKE %串%`，串里的 `%` 和 `_` 按通配符生效——界面没有让用户
 * 转义字符的入口。每组查询都带 `projectId`，只搜本项目；没有命中的分组不出现在结果里。
 */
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

/**
 * 锚点指向的对象是否还在。
 *
 * 每个分支都同时按 `id` 与 `projectId` 查询，别的项目的 ID 一律 false。返回 false 时前端把
 * 「继续上次」横幅切成「内容已不可用」并给回项目总览的入口，不自动跳转到已删除的对象。
 */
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

/**
 * 锚点对象在「继续上次」横幅里显示的名称。
 *
 * 取对象的主文本字段（章节标题、分集名、分镜提示词、轨提示词、资产名、任务描述），
 * 对象不存在时退回 `${objectKind} · ${objectId}`。
 */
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

/** 把任意输入（路由请求体、旧持久化值）过一遍 `WorkflowSessionSchema`，不通过就返回空会话。 */
export function normalizeWorkflowSession(input: unknown): WorkflowSession {
  const parsed = WorkflowSessionSchema.safeParse(input);
  return parsed.success ? parsed.data : emptySession();
}
