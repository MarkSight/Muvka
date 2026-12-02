"use client";

/**
 * 小说阶段的 owner 页面：以「设置 / 设定集 / 章节 / 事件」四个 sheet 串起从建稿到大纲、正文、事件确认的流程。
 *
 * 数据通道：查询 key 都由本文件持有，形如 `["novels"|"chapters"|"bible"|"tasks"|"events"|"chapter"|"novelMemory", projectId…]`；
 * 生成中的文本订阅项目 layout 里 `GenerationStreamProvider` 打开的那条 SSE 通道，按 `bible:` / `outline:` /
 * `chapter:` / `events:` 加主键订阅。流只用于实时预览，落库内容才是事实来源，流结束后按重新拉取的结果渲染。
 * 边界：任务是否在跑要同时看 `["tasks", projectId]` 里的活动任务和业务行上的生成状态，不看流是否还开着；
 * 事件确认到此为止，送去剧本由 `script` 页接手；本文件不自己开 EventSource，也不直接写库。
 * 状态：loading（各 sheet 首次加载）、空态（无小说 / 无设定集 / 无章节）、操作错误横幅、生成中（按钮转圈加流式区）。
 * 鍝嶅簲寮忥細姝ｆ枃涓庣洰褰曢殢宸ヤ綔鍖哄彲鐢ㄥ搴﹀垎鏍忥紱绐勫睆鎸夊崟鍒楁帓甯冦€傜洰褰曚繚鐣欐嫋鎷戒笌涓婄Щ/涓嬬Щ鍏ュ彛銆? * 动画：只用 `animate-spin` / `animate-pulse`（`transform`/`opacity`），无 SVG 百分比变换，也未做
 * `prefers-reduced-motion` 分支。
 * 被 `novelEventsI18n.test.ts`、`progressiveLoading.test.ts`、`workflowAnchorWiring.test.tsx`、
 * `resultVisualSystem.test.ts`、`EmptyState.test.tsx` 按源码文本扫描：`EventsSheet` 到文件末尾这段里，
 * 注释不得出现 ASCII 引号包裹的英文指标表头；其余断言只要求代码里存在固定片段，注释不影响。
 */

import { useConfirm } from "@/components/ConfirmDialog";
import { OutlineSidebar } from "@/components/OutlineSidebar";
import { LoadingPanel } from "@/components/StageLoadingShell";
import { StateChip } from "@/components/StateChip";
import { StreamingItemList, StreamingTextView } from "@/components/StreamingOutput";
import { ManuscriptImportPanel } from "@/components/novel/ManuscriptImportPanel";
import { PageToolbar } from "@/components/shell/PageToolbar";
import { requestOpenTermReplace } from "@/components/textReplace/ProjectTermReplaceDialog";
import { EmptyState } from "@/components/workflow/EmptyState";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";
import { api } from "@/lib/api";
import { isStreaming, useGenerationStream } from "@/lib/client/generationStream";
import { activeOnlyQueryRefetchInterval } from "@/lib/client/polling";
import {
  type TaskLike,
  isActiveTask,
  isEquivalentTaskActive,
  taskButtonState,
} from "@/lib/client/taskButtons";
import { tasksQueryKey } from "@/lib/client/taskQueueStore";
import {
  invalidateTaskSubmissionQueries,
  taskSubmissionErrorMessage,
} from "@/lib/client/taskSubmission";
import { estimateTextareaRows } from "@/lib/client/textareaRows";
import { evaluateSourceAnchor } from "@/lib/eventSourceAnchor";
import { useI18n } from "@/lib/i18n/provider";
import {
  DEFAULT_NOVEL_CHAPTER_TARGET_WORDS,
  DEFAULT_NOVEL_TARGET_CHAPTERS,
  NOVEL_PROJECT_PREFILL_VERSION,
  UNTITLED_NOVEL,
} from "@muvka/shared";
import { isActiveGenerationState } from "@muvka/shared/enums";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Loader2, MoreHorizontal } from "lucide-react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Fragment, useEffect, useRef, useState } from "react";
import "./novelWorkbench.css";

/** 小说主表行；每个项目取其第一行（`novels.data.novels[0]`）作为当前小说。 */
interface NovelRow {
  id: string;
  title: string;
  /** `authored`（作者新建）或 `import`（导入成稿）；决定首个可用 sheet 是设定集还是章节。 */
  mode: string;
  idea: string;
  styleId: string;
  status: string;
  /** 建稿参数，键名见 `NovelSetupSchema`：`chapterTargetWords` / `targetChapters` / `tone`。 */
  setup: Record<string, unknown>;
}

/** 项目详情接口中用于首次初始化小说原创设定的字段。 */
interface NovelProjectSetupSource {
  name: string;
  intro: string;
  genre: string;
  artStyle: string;
  episodeCount: number;
  episodeDurationSec: number;
  videoRatio: string;
  imageQuality: string;
}

interface NovelSetupDraft {
  title: string;
  idea: string;
  tone: string;
  words: number | "";
  total: number | "";
}

function savedSetupInteger(value: unknown, fallback: number): number | "" {
  if (value === null) return "";
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** 给没有小说的新项目或可识别的旧空白草稿初次 seed；version=1 后所有空值都属于用户。
 * 章节数缺省时跟随项目总集数（一集一章的默认对应），无有效集数才回退常量。 */
function initialNovelSetupDraft(
  project: NovelProjectSetupSource,
  novel: NovelRow | null,
): NovelSetupDraft {
  const setup = novel?.setup ?? {};
  const projectPrefillApplied = setup.projectPrefillVersion === NOVEL_PROJECT_PREFILL_VERSION;
  const legacyBlankDraft =
    !!novel &&
    !projectPrefillApplied &&
    (!novel.title || novel.title === UNTITLED_NOVEL) &&
    !novel.idea;
  const titleNeedsLegacySeed = legacyBlankDraft;
  const ideaNeedsLegacySeed = legacyBlankDraft;
  return {
    title: novel ? (titleNeedsLegacySeed ? project.name : novel.title) : project.name,
    idea: novel ? (ideaNeedsLegacySeed ? project.intro : novel.idea) : project.intro,
    tone: typeof setup.tone === "string" ? setup.tone : "",
    words: savedSetupInteger(setup.chapterTargetWords, DEFAULT_NOVEL_CHAPTER_TARGET_WORDS),
    total: savedSetupInteger(
      setup.targetChapters,
      Number.isInteger(project.episodeCount) && project.episodeCount > 0
        ? project.episodeCount
        : DEFAULT_NOVEL_TARGET_CHAPTERS,
    ),
  };
}

/** 故事设定集行；没生成过时接口返回 null，而不是空对象。 */
interface BibleRow {
  novelId: string;
  /** 结构化字段，按 `STRING_SECTIONS` / `LIST_SECTIONS` 编辑，另有 `characters` 数组。 */
  structured: Record<string, unknown>;
  content: string;
  /** 生成状态，取值见 `GenerationState`；`queued`/`generating` 时页面改展示流式文本。 */
  state: string;
  /** 上次失败原因，null = 没有失败。 */
  errorReason: string | null;
}

/** 章节列表行，来自 `/chapters?view=summary`，不含正文。 */
interface ChapterRow {
  id: string;
  /** 0 基序号，界面显示时加一。 */
  index: number;
  title: string;
  /** 摘要视图不一定带正文；带回来时只作展开前的占位，正文以 `["chapter", projectId, id]` 为准。 */
  content?: string;
  outline: string;
  summary: string;
  wordCount: number;
  /** 正文写作状态，取值见 `GenerationState`；活动状态只有 `queued`/`generating`。 */
  writeState: string;
  /** 正文写作的失败原因，null = 没有失败。 */
  writeError: string | null;
  /** 事件抽取状态，与 `writeState` 同一套取值。 */
  eventState: string;
  eventError: string | null;
}

/** 抽取出的改编事件行；`chapterTitle` 等章节信息由接口反范式带回。 */
interface EventRow {
  id: string;
  chapterId: string;
  chapterTitle: string;
  chapterContent?: string;
  /** 章节序号（0 基）与章内事件序号（0 基，取 `order`），两者都允许缺失。 */
  chapterIndex?: number;
  eventIndex?: number;
  characters: string[];
  coreEvent: string;
  /** 0–10，与主线的关联强度。 */
  mainPlotRelevance: number;
  /** 0–10，情节、人物与悬念的信息密度。 */
  informationDensity: number;
  /** 事件时长的模型估计值，单位秒，不是渲染耗时。 */
  estimatedDurationSec: number;
  /** 0–10，情绪强度。 */
  emotionalIntensity: number;
  /** 0–10，改编价值，供保留/合并/删去的决策参考。 */
  adaptationValue: number;
  /** 引用章节正文的字符区间 `[sourceStart, sourceEnd)`，null = 没有原文锚点。 */
  sourceStart: number | null;
  sourceEnd: number | null;
  sourceQuote: string;
  /** `edited` 表示用户改过 `coreEvent` 而未经再次确认；两种已确认态都可送去剧本。 */
  confirmState: "pending" | "confirmed" | "edited" | "rejected";
  /** 首次确认或编辑时由服务端写入的时间戳（ms），`unreject` 会清空；null = 没确认过。 */
  confirmedAt: number | null;
}

/** 长期记忆快照，由每章写完后的增量累加而来。 */
interface MemoryRow {
  rollingSynopsis: string;
  /** 累计的关键事实：`characters` 映射与开放线、伏笔、时间线、canon 四组列表。 */
  keyFacts: Record<string, unknown>;
  /** 已并入记忆的最大章节序号（0 基）；-1 = 还没有章节并入。 */
  lastChapterIndex: number;
  /** 最新一章结尾的原文，续写时用来保持语感与衔接。 */
  tail: string;
}

type Tab = "setup" | "bible" | "chapters" | "events";

/** 从事件表跳到章节正文时要高亮的字符区间，下标对应 `EventRow.sourceStart/sourceEnd`。 */
interface SourceFocus {
  chapterId: string;
  start: number;
  end: number;
}

/** 任务列表的轮询间隔，单位 ms；只在有活动任务时轮询，避免空转。 */
const activeTasksRefetch = activeOnlyQueryRefetchInterval<{ tasks: TaskLike[] }>(
  1500,
  (data) => data?.tasks,
);

/**
 * 该小说是否有正在跑的设定集生成任务。
 *
 * 只看 `story_bible_generation` + `relatedObject` 指向本小说，不看 payload；
 * `novelId` 为空（小说还没建）时直接返回 false。
 */
function isStoryBibleTaskActive(tasks: TaskLike[], novelId: string | null | undefined): boolean {
  if (!novelId) return false;
  return isEquivalentTaskActive(tasks, {
    type: "story_bible_generation",
    relatedObject: { kind: "novel", id: novelId },
  });
}

/**
 * 该小说是否有活动的大纲生成任务，按 `append` 与 `count` 区分「新写」和「续写」两种提交。
 *
 * 调用方要传 `count` 才能匹配续写任务；`count` 为 undefined 时只按 `{ append }` 匹配，
 * 用于「有没有任何新写大纲在跑」这类查询。
 */
function isChapterOutlineTaskActive(
  tasks: TaskLike[],
  novelId: string | null | undefined,
  append: boolean,
  count?: number,
): boolean {
  if (!novelId) return false;
  return isEquivalentTaskActive(tasks, {
    type: "chapter_outline_generation",
    relatedObject: { kind: "novel", id: novelId },
    payload: count === undefined ? { append } : { append, count },
  });
}

/** 该小说是否有任意活动的大纲任务，忽略 `append`/`count`；用于「大纲写入中」的全局禁用。 */
function isAnyChapterOutlineTaskActive(
  tasks: TaskLike[],
  novelId: string | null | undefined,
): boolean {
  if (!novelId) return false;
  return tasks.some(
    (task) =>
      isActiveTask(task) &&
      task.type === "chapter_outline_generation" &&
      task.relatedObject?.kind === "novel" &&
      task.relatedObject.id === novelId,
  );
}

/** 指定章节是否有活动的正文写作任务。 */
function isChapterWritingTaskActive(tasks: TaskLike[], chapterId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "chapter_writing",
    relatedObject: { kind: "chapter", id: chapterId },
  });
}

/** 是否有任意章节在写正文；章节列表的整组写作按钮据此禁用，避免同时写多章。 */
function isAnyChapterWritingTaskActive(tasks: TaskLike[]): boolean {
  return tasks.some((task) => isActiveTask(task) && task.type === "chapter_writing");
}

/** 指定章节是否有活动的事件抽取任务。 */
function isChapterEventExtractionTaskActive(tasks: TaskLike[], chapterId: string): boolean {
  return isEquivalentTaskActive(tasks, {
    type: "chapter_event_extraction",
    relatedObject: { kind: "chapter", id: chapterId },
  });
}

/**
 * 小说阶段的路由组件：拉取项目级查询、按 URL 锚点选择 sheet，并把数据分发给四个 sheet。
 *
 * 查询都挂 `projectId`，切项目时 React Query 自动按 key 隔离；`[projectId]` 变化会重建 hooks，
 * 不做手动清理。自动落位只在用户没手动切过 tab 时生效。
 */
export default function NovelPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const queryClient = useQueryClient();
  const [chosenTab, setTab] = useState<Tab | null>(null);
  const searchParams = useSearchParams();
  const requestedChapter =
    searchParams.get("objectKind") === "chapter" ? searchParams.get("objectId") : null;
  const [chapterId, setChapterId] = useState<string | null>(null);
  const settingsRef = useRef<HTMLDetailsElement>(null);
  // 外部章节锚点优先；查询刷新不会覆盖手动选择的工作区。
  useEffect(() => {
    if (requestedChapter) {
      setChapterId(requestedChapter);
      setTab("chapters");
    }
  }, [requestedChapter]);
  const handleTabChange = (next: Tab) => {
    if (settingsRef.current) settingsRef.current.open = false;
    setTab(next);
  };
  const [sourceFocus, setSourceFocus] = useState<SourceFocus | null>(null);
  /** 按 key 前缀失效项目级查询，key 的第二段固定是 `projectId`。 */
  const invalidate = (key: string) => queryClient.invalidateQueries({ queryKey: [key, projectId] });

  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: NovelProjectSetupSource }>(`/api/projects/${projectId}`),
  });

  const novels = useQuery({
    queryKey: ["novels", projectId],
    queryFn: () => api<{ novels: NovelRow[] }>(`/api/projects/${projectId}/novel`),
  });
  const novel = novels.data?.novels[0] ?? null;

  const chapters = useQuery({
    queryKey: ["chapters", projectId],
    queryFn: () =>
      api<{ chapters: ChapterRow[] }>(`/api/projects/${projectId}/chapters?view=summary`),
    // 列表页要看到章节写作/抽取的进度，所以只要还有活动状态就每 2000ms 拉一次。
    refetchInterval: activeOnlyQueryRefetchInterval<{ chapters: ChapterRow[] }>(
      2000,
      (data) => data?.chapters,
    ),
  });

  const bible = useQuery({
    queryKey: ["bible", projectId],
    queryFn: () => api<{ bible: BibleRow | null }>(`/api/projects/${projectId}/novel/bible`),
    refetchInterval: (q) =>
      q.state.data?.bible && isActiveGenerationState(q.state.data.bible.state) ? 2000 : false,
  });

  const tasks = useQuery({
    queryKey: tasksQueryKey(projectId),
    queryFn: () => api<{ tasks: TaskLike[] }>(`/api/projects/${projectId}/tasks`),
    refetchInterval: activeTasksRefetch,
  });

  const hasNovel = !!novel;
  const hasChapters = (chapters.data?.chapters.length ?? 0) > 0;
  const tab = chosenTab ?? (
    requestedChapter || hasChapters || (hasNovel && (chapters.isPending || chapters.isError))
      ? "chapters"
      : !hasNovel
        ? "setup"
        : novel.mode === "authored" ? "bible" : "chapters"
  );

  const events = useQuery({
    queryKey: ["events", projectId],
    queryFn: () => api<{ events: EventRow[] }>(`/api/projects/${projectId}/events`),
    // 事件表数据量大且只在事件页用，切到该 tab 才拉。
    enabled: tab === "events",
  });

  const hasBible = !!bible.data?.bible;
  // 有设定集可依才能写正文：作者新建的小说始终可写，导入的小说要先生成设定集。
  const canWrite = novel?.mode === "authored" || hasBible;
  const taskRows = tasks.data?.tasks ?? [];

  // 骨架生成期间来源被锁（D-004）：横幅提示用户暂不能改稿；硬保证在服务端写入命令里。
  const skeletonLocked = taskRows.some(
    (task) =>
      (task.state === "pending" || task.state === "running") &&
      task.type === "creative_document_generation" &&
      task.payload?.target === "skeleton",
  );

  // 章节查询只在列表里已有活动行时才轮询；大纲任务本身生成的是新章节，列表为空时不会触发轮询。
  // 所以用任务查询兜底：上一轮还活动的大纲任务这一轮不再活动（成功、失败或消失）时失效章节查询。
  const activeOutlineTaskIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    const now = new Set<string>();
    for (const task of tasks.data?.tasks ?? []) {
      if (task.id && task.type === "chapter_outline_generation" && isActiveTask(task)) {
        now.add(task.id);
      }
    }
    const finished = [...activeOutlineTaskIds.current].some((id) => !now.has(id));
    activeOutlineTaskIds.current = now;
    if (finished) void queryClient.invalidateQueries({ queryKey: ["chapters", projectId] });
  }, [tasks.data, queryClient, projectId]);

  const tabs = [
    { id: "chapters", label: t.chapters },
    { id: "bible", label: t.storyBible },
    { id: "events", label: t.events },
  ] as const;

  return (
    <div className="novel-workbench">
      <PageToolbar
        title={t.novel}
        bleed
        tabs={
          <nav className="novel-switcher" aria-label={t.novel}>
            {tabs.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                className={`tab ${tab === id ? "tab-active" : ""}`}
                aria-current={tab === id ? "true" : undefined}
                onClick={() => handleTabChange(id)}
              >
                {label}
              </button>
            ))}
          </nav>
        }
        actions={
          <details ref={settingsRef} className="novel-options">
            <summary className="cursor-pointer text-13 text-fg-muted">{t.settings}</summary>
            <div className="panel novel-options-popover">
              <button
                type="button"
                className="btn-ghost"
                aria-current={tab === "setup" ? "true" : undefined}
                onClick={() => {
                  handleTabChange("setup");
                  settingsRef.current?.querySelector("summary")?.focus();
                }}
              >
                {t.novelSetup}
              </button>
              <button type="button" className="btn-ghost" onClick={requestOpenTermReplace}>
                {t.termReplaceTitle}
              </button>
            </div>
          </details>
        }
      />

      {skeletonLocked && (
        <p className="text-12 text-status-warning-fg" data-testid="skeleton-source-lock-hint">
          {t.skeletonSourceLockedHint}
        </p>
      )}

      {tab === "setup" &&
        (!project.data || !novels.data ? (
          project.isError || novels.isError ? (
            <NovelSetupLoadError
              error={project.error ?? novels.error ?? new Error("not_found")}
              onRetry={() => {
                void project.refetch();
                void novels.refetch();
              }}
            />
          ) : (
            <LoadingPanel label={t.loading} />
          )
        ) : (
          <SetupSheet
            key={projectId}
            projectId={projectId}
            project={project.data.project}
            novel={novel}
            queryError={project.isError ? project.error : novels.isError ? novels.error : null}
            onRetry={() => {
              void project.refetch();
              void novels.refetch();
            }}
            onChanged={() => {
              invalidate("novels");
            }}
          />
        ))}
      {tab === "bible" &&
        (bible.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <BibleSheet
            projectId={projectId}
            bible={bible.data?.bible ?? null}
            hasNovel={hasNovel}
            novelId={novel?.id ?? bible.data?.bible?.novelId ?? null}
            tasks={taskRows}
            onChanged={() => {
              invalidate("bible");
              invalidate("chapters");
              invalidate("novels");
              invalidate("tasks");
            }}
            onOpenSetup={() => setTab("setup")}
          />
        ))}
      {tab === "chapters" &&
        (chapters.isError && !chapters.data ? (
          <div className="panel space-y-2 p-4" role="alert">
            <p>{t.failedToLoadWorkspace}</p>
            <button type="button" className="btn-ghost" onClick={() => void chapters.refetch()}>
              {t.retry}
            </button>
          </div>
        ) : chapters.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <ChaptersSheet
            projectId={projectId}
            chapters={chapters.data?.chapters ?? []}
            canWrite={canWrite}
            novelId={novel?.id ?? bible.data?.bible?.novelId ?? null}
            tasks={taskRows}
            chapterId={chapterId}
            sourceFocus={sourceFocus}
            onSelectChapter={(id) => {
              setSourceFocus(null);
              setChapterId(id);
            }}
            onOpenPrerequisite={() => handleTabChange(hasNovel ? "bible" : "setup")}
            onChanged={() => {
              invalidate("chapters");
              invalidate("tasks");
            }}
          />
        ))}
      {tab === "events" &&
        (events.isLoading ? (
          <LoadingPanel label={t.loading} />
        ) : (
          <EventsSheet
            projectId={projectId}
            events={events.data?.events ?? []}
            onSourceFocus={(focus) => {
              setSourceFocus(focus);
              setChapterId(focus.chapterId);
              setTab("chapters");
            }}
          />
        ))}
    </div>
  );
}

// ── 设置 ─────────────────────────────────────────────────────────────────────

/**
 * 「设置」sheet：已经有小说就只读展示建稿参数，没有则提供「作者新建」和「导入成稿」两种建稿表单。
 *
 * 两种模式打的是同一个 `POST /novel`，只用 `mode` 区分；成功后由父组件失效 `["novels", projectId]`。
 * 建稿是一次性动作，没有编辑入口，所以这里不需要确认弹窗。
 */
function NovelSetupLoadError({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <div className="panel space-y-2 p-4 text-14" role="alert" data-testid="novel-setup-load-error">
      <p>{t.novelSetupLoadFailed}</p>
      <p className="text-fg-muted">{error.message}</p>
      <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
        {t.retry}
      </button>
    </div>
  );
}

function SetupSheet({
  projectId,
  project,
  novel,
  queryError,
  onRetry,
  onChanged,
}: {
  projectId: string;
  project: NovelProjectSetupSource;
  novel: NovelRow | null;
  queryError: Error | null;
  onRetry: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<"authored" | "import">(
    novel?.mode === "import" ? "import" : "authored",
  );
  const [savedNovel, setSavedNovel] = useState<NovelRow | null>(null);
  const currentNovel = novel ?? savedNovel;
  const initial = initialNovelSetupDraft(project, novel);
  const [title, setTitle] = useState(() => initial.title);
  const [idea, setIdea] = useState(() => initial.idea);
  /** 空串表示用户主动清空该可选数值；保存为 null。 */
  const [words, setWords] = useState<number | "">(() => initial.words);
  const [total, setTotal] = useState<number | "">(() => initial.total);
  const [tone, setTone] = useState(() => initial.tone);
  const setupPayload = () => ({
    mode: "authored" as const,
    title,
    idea,
    setup: {
      chapterTargetWords: words === "" ? null : words,
      targetChapters: total === "" ? null : total,
      tone,
    },
  });
  const validNumberSettings = [words, total].every(
    (value) => value === "" || (Number.isInteger(value) && value > 0),
  );
  const saveSetup = useMutation({
    mutationFn: async () => {
      const response = await api<{ novel: NovelRow }>(`/api/projects/${projectId}/novel`, {
        method: "PUT",
        json: setupPayload(),
      });
      return response.novel;
    },
    onSuccess: (saved) => {
      setSavedNovel(saved);
      onChanged();
    },
  });
  const generateBible = useMutation({
    mutationFn: async () => {
      const response = await api<{ novel: NovelRow }>(`/api/projects/${projectId}/novel`, {
        method: "PUT",
        json: setupPayload(),
      });
      await api(`/api/projects/${projectId}/novel/bible`, { method: "POST" });
      return response.novel;
    },
    onSuccess: (saved) => {
      setSavedNovel(saved);
      onChanged();
      void queryClient.invalidateQueries({ queryKey: ["bible", projectId] });
      void queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) });
    },
    onSettled: onChanged,
  });
  if (currentNovel?.mode === "import") {
    return (
      <div className="panel space-y-2 p-4 text-14">
        <Row label={t.novelTitle}>
          {currentNovel.title === UNTITLED_NOVEL ? t.untitledNovel : currentNovel.title}
        </Row>
        <Row label={t.novelMode}>{t.importExisting}</Row>
        <Row label={t.status}>{currentNovel.status}</Row>
      </div>
    );
  }

  return (
    <div className="novel-setup">
      {!currentNovel && (
        <fieldset className="panel novel-switcher" aria-label={t.novelMode}>
          <button
            type="button"
            className={`tab ${mode === "authored" ? "tab-active" : ""}`}
            aria-pressed={mode === "authored"}
            onClick={() => setMode("authored")}
          >
            {t.authorNew}
          </button>
          <button
            type="button"
            className={`tab ${mode === "import" ? "tab-active" : ""}`}
            aria-pressed={mode === "import"}
            onClick={() => setMode("import")}
          >
            {t.importExisting}
          </button>
        </fieldset>
      )}

      {currentNovel || mode === "authored" ? (
        <div className="novel-setup-grid">
          {queryError && (
            <div className="rounded-lg border border-line p-3 text-14" role="alert">
              <p>{t.novelSetupLoadFailed}</p>
              <p className="text-fg-muted">{queryError.message}</p>
              <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={onRetry}>
                {t.retry}
              </button>
            </div>
          )}
          <div className="panel novel-paper space-y-3 p-4">
            <label className="block text-12 text-fg-muted">
              {t.novelTitle}
              <input
                className="input mt-1"
                placeholder={t.novelTitle}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label className="block text-12 text-fg-muted" htmlFor="novel-idea">
              {t.novelIdea}
              <AutoGrowTextarea
                id="novel-idea"
                minRows={7}
                charsPerLine={60}
                className="mt-1 text-14"
                placeholder={t.novelIdea}
                value={idea}
                onChange={(e) => setIdea(e.target.value)}
              />
            </label>
          </div>
          <div className="panel novel-tools space-y-3 p-4">
            <h2 className="text-14 font-medium text-fg-heading">{t.novelSetup}</h2>
            <label className="text-12 text-fg-muted">
              {t.novelTone}
              <input
                className="input mt-1"
                aria-label={t.novelTone}
                value={tone}
                onChange={(e) => setTone(e.target.value)}
              />
            </label>
            <label className="text-12 text-fg-muted">
              {t.wordsPerChapter}
              <input
                type="number"
                min={1}
                step={1}
                className="input mt-1"
                aria-label={t.wordsPerChapter}
                value={words}
                onChange={(e) => setWords(e.target.value === "" ? "" : Number(e.target.value))}
              />
            </label>
            <label className="text-12 text-fg-muted">
              {t.totalChapters}
              <input
                type="number"
                min={1}
                step={1}
                className="input mt-1"
                aria-label={t.totalChapters}
                value={total}
                onChange={(e) => setTotal(e.target.value === "" ? "" : Number(e.target.value))}
              />
            </label>
          </div>
          {(saveSetup.isError || generateBible.isError) && (
            <p className="text-13 text-status-danger-fg" role="alert">
              {t.novelSetupSaveFailed}:{" "}
              {String(saveSetup.error?.message ?? generateBible.error?.message)}
            </p>
          )}
          <div className="panel novel-command">
            <button
              type="button"
              className="btn btn-secondary"
              disabled={!validNumberSettings || saveSetup.isPending || generateBible.isPending}
              onClick={() => saveSetup.mutate()}
            >
              {t.saveNovelSetup}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                !title.trim() ||
                !idea.trim() ||
                !validNumberSettings ||
                saveSetup.isPending ||
                generateBible.isPending
              }
              onClick={() => generateBible.mutate()}
            >
              {t.generateBible}
            </button>
          </div>
        </div>
      ) : (
        <ManuscriptImportPanel projectId={projectId} onImported={onChanged} />
      )}
    </div>
  );
}

// ── 设定集 ────────────────────────────────────────────────────────────────────

// 元组含义 `[structuredKey, i18nKey, wide]`：`wide` 为 true 的字段（世界、设定、主线、梗概）
// 占满整行并用更高的输入框；其余短字段两列并排。改动时同步 `StoryBibleSchema` 的字段名。
const STRING_SECTIONS: [string, string, boolean][] = [
  ["genre", "bibleGenre", false],
  ["premise", "biblePremise", false],
  ["theme", "bibleTheme", false],
  ["powerSystem", "biblePowerSystem", false],
  ["conflict", "bibleConflict", false],
  ["styleNotes", "bibleStyleNotes", false],
  ["world", "bibleWorld", true],
  ["lore", "bibleLore", true],
  ["mainPlot", "bibleMainPlot", true],
  ["synopsis", "bibleSynopsis", true],
];
/** 同样是 `[structuredKey, i18nKey]`，按「一行一条」的文本域编辑，读写时用换行切分数组。 */
const LIST_SECTIONS: [string, string][] = [
  ["factions", "bibleFactions"],
  ["characterArcs", "bibleCharacterArcs"],
];

/**
 * 随内容自动增高的文本域：只把 `rows` 交给 `estimateTextareaRows` 估算，不监听输入高度。
 *
 * `className` 会拼在固定样式之后，调用方可以用它覆盖字号；`rows` 与 `value` 由本组件接管，
 * 传入也会被覆盖。
 */
function AutoGrowTextarea({
  value,
  minRows,
  charsPerLine,
  className = "",
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  value: string;
  minRows: number;
  charsPerLine: number;
}) {
  return (
    <textarea
      {...props}
      rows={estimateTextareaRows(value, { minRows, charsPerLine })}
      className={`input overflow-hidden resize-none whitespace-pre-wrap text-fg ${className}`}
      value={value}
    />
  );
}

/**
 * 「设定集」sheet：展示/编辑 `structured`，生成新设定集，或从设定集直接生成章节大纲。
 *
 * 三种空态：没有小说（交给 `EmptyState` 引导去设置页）、有小说但没设定集（只给一个生成按钮）、
 * 有设定集（可编辑表单）。编辑的是本地 `draft`，只有点保存才整体 PUT 覆盖。
 * 生成中的文本来自 `bible:{novelId}` 流：流在跑时表单整块换成流式区域；`bibleActive` 期间保存、
 * 重新生成与生成大纲三个按钮都禁用。
 */
function BibleSheet({
  projectId,
  bible,
  hasNovel,
  novelId,
  tasks,
  onChanged,
  onOpenSetup,
}: {
  projectId: string;
  bible: BibleRow | null;
  hasNovel: boolean;
  novelId: string | null;
  tasks: TaskLike[];
  onChanged: () => void;
  /** 空态主按钮：把用户带到能真正导入小说的 sheet。 */
  onOpenSetup: () => void;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  // 成功类提交提示单独走中性面板；operationMessage 保留给错误横幅。
  const [operationNotice, setOperationNotice] = useState<string | null>(null);
  const bibleStream = useGenerationStream(novelId ? `bible:${novelId}` : null);

  // 每次 bible 数据对象变化都重置草稿（生成期间 2s 轮询也会触发）；
  // 生成中表单不渲染，所以正常流程下不会冲掉用户正在编辑的内容。
  useEffect(() => {
    if (bible) setDraft(bible.structured ?? {});
  }, [bible]);

  const regen = useMutation({
    mutationFn: () => api(`/api/projects/${projectId}/novel/bible`, { method: "POST" }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const save = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/bible`, {
        method: "PUT",
        json: { structured: draft },
      }),
    onSuccess: onChanged,
  });
  const outline = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/outline`, {
        method: "POST",
        json: { append: false },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });

  if (!hasNovel) {
    return (
      <EmptyState
        spec={{
          variant: "import",
          iconKey: "import",
          titleKey: "workflowEmptyNovelTitle",
          bodyKey: "workflowEmptyNovelBody",
          primaryCta: { labelKey: "workflowEmptyNovelCta", onClick: onOpenSetup },
        }}
      />
    );
  }
  // 还没有设定集（例如刚导入的小说，或首次生成之前）：在这里提供生成入口；
  // 导入的小说会以已导入的稿件为依据反推设定集。
  if (!bible) {
    const generateState = taskButtonState({
      label: t.generateBible,
      activeLabel: t.generating,
      active: isStoryBibleTaskActive(tasks, novelId),
      submitting: regen.isPending,
    });
    return (
      <div className="space-y-3">
        {operationMessage && (
          <div className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-13 text-status-danger-fg">
            {operationMessage}
          </div>
        )}
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "workflowGuideEmptyActionTitle",
            bodyKey: "noBibleYet",
          }}
          action={
            <button
              type="button"
              className="btn"
              disabled={generateState.disabled}
              onClick={() => regen.mutate()}
            >
              {generateState.busy && <Loader2 size={13} className="animate-spin" />}
              {generateState.label}
            </button>
          }
        />
      </div>
    );
  }

  const setField = (key: string, value: unknown) => setDraft((prev) => ({ ...prev, [key]: value }));

  /** 角色是对象数组，这里按下标整表替换；下标对应渲染时的顺序，不持久化成标识。 */
  const characters: Record<string, unknown>[] = Array.isArray(draft.characters)
    ? (draft.characters as Record<string, unknown>[])
    : [];
  const updateChar = (i: number, key: string, val: string) =>
    setField(
      "characters",
      characters.map((c, idx) => (idx === i ? { ...c, [key]: val } : c)),
    );
  /** 新增的角色四个字段都空着，服务端 `StoryBibleCharacterSchema` 要求非空，保存前要填。 */
  const addChar = () =>
    setField("characters", [...characters, { name: "", role: "", bio: "", arc: "" }]);
  const removeChar = (i: number) =>
    setField(
      "characters",
      characters.filter((_, idx) => idx !== i),
    );

  // 生成中的判定合并两处来源：行上的状态字段与任务队列，任一在跑都算忙。
  const bibleActive =
    isActiveGenerationState(bible.state) || isStoryBibleTaskActive(tasks, novelId);
  // 这里指的是「新写大纲」，提交的 payload 只有 `{ append: false }`，所以不传 count 匹配。
  const outlineActive = isChapterOutlineTaskActive(tasks, novelId, false);
  const regenerateState = taskButtonState({
    label: t.regenerateBible,
    activeLabel: t.generating,
    active: bibleActive,
    submitting: regen.isPending,
  });
  const saveState = taskButtonState({
    label: t.saveBible,
    submittingLabel: t.saveBible,
    disabled: bibleActive,
    submitting: save.isPending,
  });
  const outlineState = taskButtonState({
    label: t.generateOutline,
    activeLabel: t.generating,
    active: outlineActive,
    submitting: outline.isPending,
    disabled: bibleActive,
  });

  return (
    <section className="space-y-4" aria-label={t.storyBible}>
      <div className="panel novel-command">
        <StateChip state={bible.state} error={bible.errorReason} showSpinner />
        <button
          type="button"
          className="btn btn-secondary"
          disabled={regenerateState.disabled}
          onClick={async () => {
            // 重新生成会覆盖当前这份设定集（含手工改动），所以先确认。
            if (!(await confirm(t.regenerateConfirm))) return;
            regen.mutate();
          }}
        >
          {regenerateState.busy && <Loader2 size={13} className="animate-spin" />}
          {regenerateState.label}
        </button>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={saveState.disabled}
          onClick={() => save.mutate()}
        >
          {saveState.busy && <Loader2 size={13} className="animate-spin" />}
          {saveState.label}
        </button>
        <button
          type="button"
          className="btn"
          disabled={outlineState.disabled}
          onClick={() => outline.mutate()}
        >
          {outlineState.busy && <Loader2 size={13} className="animate-spin" />}
          {outlineState.label}
        </button>
      </div>

      {operationNotice && <div className="panel p-3 text-13 text-fg-muted">{operationNotice}</div>}

      {operationMessage && (
        <div className="panel border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg">
          {operationMessage}
        </div>
      )}

      {isStreaming(bibleStream) ? (
        <div className="panel result-surface p-4">
          <StreamingTextView text={bibleStream?.text ?? ""} className="text-14" plain />
        </div>
      ) : (
        <div className="panel result-surface grid grid-cols-1 gap-x-4 gap-y-3 p-4 sm:grid-cols-2 novel-paper">
          {STRING_SECTIONS.map(([key, labelKey, wide]) => (
            <label
              key={key}
              htmlFor={`bible-${key}`}
              className={`flex h-full flex-col text-12 text-fg-muted ${wide ? "sm:col-span-2" : ""}`}
            >
              {t[labelKey as keyof typeof t]}
              <AutoGrowTextarea
                id={`bible-${key}`}
                minRows={wide ? 3 : 2}
                charsPerLine={wide ? 118 : 56}
                className="mt-1 min-w-0 flex-1 text-14"
                value={typeof draft[key] === "string" ? (draft[key] as string) : ""}
                onChange={(e) => setField(key, e.target.value)}
              />
            </label>
          ))}
          {LIST_SECTIONS.map(([key, labelKey]) => (
            <label
              key={key}
              htmlFor={`bible-${key}`}
              className="flex h-full flex-col text-12 text-fg-muted sm:col-span-2"
            >
              {t[labelKey as keyof typeof t]}{" "}
              <span className="text-fg-subtle">({t.biblePerLine})</span>
              <AutoGrowTextarea
                id={`bible-${key}`}
                minRows={2}
                charsPerLine={118}
                className="mt-1 min-w-0 flex-1 text-14"
                value={Array.isArray(draft[key]) ? (draft[key] as string[]).join("\n") : ""}
                onChange={(e) => setField(key, e.target.value.split("\n").filter(Boolean))}
              />
            </label>
          ))}
          <div className="text-12 text-fg-muted sm:col-span-2">
            <div className="mb-1 flex items-center justify-between">
              <span>{t.bibleCharacters}</span>
              <button type="button" className="btn-ghost btn-xs" onClick={addChar}>
                {t.addCharacter}
              </button>
            </div>
            <div className="space-y-2">
              {characters.length === 0 && <p className="text-fg-subtle">-</p>}
              {characters.map((c, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: in-place editor, rows only added/removed at the end
                <div key={i} className="space-y-2 rounded-lg border border-line p-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      className="input min-w-0 flex-1"
                      placeholder={t.charName}
                      value={String(c.name ?? "")}
                      onChange={(e) => updateChar(i, "name", e.target.value)}
                    />
                    <input
                      className="input min-w-0 flex-1"
                      placeholder={t.charRole}
                      value={String(c.role ?? "")}
                      onChange={(e) => updateChar(i, "role", e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn-ghost btn-xs"
                      onClick={() => removeChar(i)}
                    >
                      {t.delete}
                    </button>
                  </div>
                  <AutoGrowTextarea
                    minRows={2}
                    charsPerLine={110}
                    className="text-14"
                    placeholder={t.charBio}
                    value={String(c.bio ?? "")}
                    onChange={(e) => updateChar(i, "bio", e.target.value)}
                  />
                  <AutoGrowTextarea
                    minRows={2}
                    charsPerLine={110}
                    className="text-14"
                    placeholder={t.charArc}
                    value={String(c.arc ?? "")}
                    onChange={(e) => updateChar(i, "arc", e.target.value)}
                  />
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
      {dialog}
    </section>
  );
}

// ── 章节 ─────────────────────────────────────────────────────────────────────

/**
 * 「章节」sheet：章节表格、单章/整本写作、换路重写、续写大纲，以及事件抽取的入口。
 *
 * 写正文与抽事件都会建任务，成功提交后失效 `["chapters", projectId]`、`["chapter", projectId]`
 * 和任务列表，实际文本由 worker 落库后再拉取；URL 带章节锚点时会自动展开该章并滚动到可见区。
 * 展开某一章才渲染 `ChapterContent`（按需拉正文）和 `ChapterEventsStream`（订阅该章的流）。
 */
function ChaptersSheet({
  projectId,
  chapters,
  canWrite,
  novelId,
  tasks,
  chapterId,
  sourceFocus,
  onSelectChapter,
  onOpenPrerequisite,
  onChanged,
}: {
  projectId: string;
  chapters: ChapterRow[];
  canWrite: boolean;
  /** 小说 id：没有小说时为空，流订阅与大纲任务判定都要先过这一关。 */
  novelId: string | null;
  tasks: TaskLike[];
  /** 从事件表跳转过来的高亮区间；命中某章时自动展开。 */
  chapterId: string | null;
  sourceFocus: SourceFocus | null;
  onSelectChapter: (id: string) => void;
  onOpenPrerequisite: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const { confirm, dialog } = useConfirm();
  const { setAnchor } = useWorkflowAnchor(projectId);
  const queryClient = useQueryClient();
  /** 勾选待抽取事件的章节 id；章节重排后仍按 id 保留。 */
  const [selected, setSelected] = useState<string[]>([]);
  const c = chapters.find((chapter) => chapter.id === chapterId)
    ?? chapters.find((chapter) => (chapter.wordCount ?? 0) > 0 || chapter.writeState === "succeeded" || chapter.content?.trim())
    ?? chapters[0];
  const readerHeading = useRef<HTMLHeadingElement>(null);
  const selectChapter = (id: string, focusReader = false) => {
    setAnchor({ stageId: "novel", objectKind: "chapter", objectId: id });
    onSelectChapter(id);
    if (focusReader) requestAnimationFrame(() => readerHeading.current?.focus());
  };
  const [showMemory, setShowMemory] = useState(false);
  /** 续写章节数，对应 `POST /novel/outline` 的 `count`，最小 1。 */
  const [extendN, setExtendN] = useState(6);
  const [operationMessage, setOperationMessage] = useState<string | null>(null);
  // 成功类提交提示单独走中性面板；operationMessage 保留给错误横幅。
  const [operationNotice, setOperationNotice] = useState<string | null>(null);
  const outlineStream = useGenerationStream(novelId ? `outline:${novelId}` : null);
  // 正在「换路重写」的章节 id 与它的可填写作要求。
  const [reworkId, setReworkId] = useState<string | null>(null);
  const [reworkText, setReworkText] = useState("");

  const write = useMutation({
    mutationFn: (body: {
      chapterIds?: string[];
      all?: boolean;
      next?: boolean;
      instruction?: string;
    }) =>
      api<{ taskIds: string[] }>(`/api/projects/${projectId}/novel/chapters/write`, {
        method: "POST",
        json: body,
      }),
    onSuccess: (response, variables) => {
      setReworkId(null);
      setReworkText("");
      setOperationMessage(null);
      setOperationNotice(
        variables?.all && response.taskIds.length > 0 ? t.chapterWritingChainStarted : null,
      );
      invalidateTaskSubmissionQueries(queryClient, projectId, [
        ["chapters", projectId],
        ["chapter", projectId],
      ]);
      onChanged();
    },
    onError: (error) => {
      setOperationNotice(null);
      setOperationMessage(taskSubmissionErrorMessage(error, t));
    },
  });
  const extend = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/outline`, {
        method: "POST",
        json: { append: true, count: extendN },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  // 全新大纲：写出任何一章之前必须先有它，所以空章节时把它作为第一步。
  const outline = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/novel/outline`, {
        method: "POST",
        json: { append: false },
      }),
    onSuccess: () => {
      setOperationMessage(null);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  const extract = useMutation({
    mutationFn: (chapterIds: string[]) =>
      api(`/api/projects/${projectId}/chapters/extract`, {
        method: "POST",
        json: { chapterIds },
      }),
    onSuccess: () => {
      setSelected([]);
      setOperationMessage(null);
      invalidateTaskSubmissionQueries(queryClient, projectId, [["events", projectId]]);
      onChanged();
    },
    onError: (error) => setOperationMessage(taskSubmissionErrorMessage(error, t)),
  });
  // 抽取前要查一遍是否已有已确认事件，用来决定要不要弹覆盖确认；
  // key 里多带一段后缀，避免和事件 sheet 的主查询互相失效。
  const existingEvents = useQuery({
    queryKey: ["events", projectId, "chapter-confirmation"],
    queryFn: () =>
      api<{ events: Pick<EventRow, "chapterIndex" | "confirmState">[] }>(
        `/api/projects/${projectId}/events`,
      ),
  });
  // 「写下一章」和行内单章写作都只认这一章：第一个 idle 或 failed 的章节。
  const writableChapters = chapters.filter(
    (chapter) => chapter.writeState === "idle" || chapter.writeState === "failed",
  );
  const nextWritableId = writableChapters[0]?.id ?? null;
  const writingActive =
    isAnyChapterWritingTaskActive(tasks) ||
    chapters.some((chapter) => isActiveGenerationState(chapter.writeState));
  // 已有抽取任务在跑的章节不重复提交；全部在跑时按钮显示为忙碌而非禁用。
  const selectedReadyForExtraction = selected.filter(
    (id) => !isChapterEventExtractionTaskActive(tasks, id),
  );
  const selectedExtractionActive =
    selected.length > 0 &&
    selectedReadyForExtraction.length === 0 &&
    selected.some((id) => isChapterEventExtractionTaskActive(tasks, id));

  // 可勾选 = 没有抽取任务在跑；表头全选只覆盖这些行。
  const selectableIds = chapters
    .filter(
      (chapter) =>
        !isActiveGenerationState(chapter.eventState) &&
        !isChapterEventExtractionTaskActive(tasks, chapter.id),
    )
    .map((chapter) => chapter.id);
  const allSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selected.includes(id));
  // 「未提取」= 正文已写完且事件状态为 idle / failed；服务端会跳过未写完的章，这里先过滤掉免得误导。
  const unextractedReadyIds = chapters
    .filter(
      (chapter) =>
        chapter.writeState === "succeeded" &&
        (chapter.eventState === "idle" || chapter.eventState === "failed") &&
        !isChapterEventExtractionTaskActive(tasks, chapter.id),
    )
    .map((chapter) => chapter.id);
  const submitExtraction = async (ids: string[]) => {
    if (ids.length === 0) return;
    // 抽取会把该章已有事件整章替换（含用户确认或编辑过的），所以有已确认事件时先弹确认。
    const hasConfirmedEvent = (existingEvents.data?.events ?? []).some(
      (event) => event.confirmState === "confirmed" || event.confirmState === "edited",
    );
    if (hasConfirmedEvent && !(await confirm(t.regenerateConfirm))) return;
    // 只提交还没有抽取任务在跑的章节，避免重复建任务。
    extract.mutate(ids);
  };

  // 还没有章节：写作无从下手，直接把真正的第一步（生成大纲）摆在这里，而不是给一个死胡同。
  if (!c) {
    if (!canWrite) {
      return (
        <EmptyState
          spec={{
            variant: novelId ? "action" : "import",
            iconKey: novelId ? "action" : "import",
            titleKey: novelId ? "workflowGuideEmptyActionTitle" : "workflowEmptyNovelTitle",
            bodyKey: novelId ? "noBibleYet" : "workflowEmptyNovelBody",
            primaryCta: {
              labelKey: novelId ? "storyBible" : "workflowEmptyNovelCta",
              onClick: onOpenPrerequisite,
            },
          }}
        />
      );
    }
    const outlineState = taskButtonState({
      label: t.generateOutline,
      activeLabel: t.generating,
      active: isChapterOutlineTaskActive(tasks, novelId, false),
      submitting: outline.isPending,
    });
    return (
      <div className="space-y-3">
        {operationMessage && (
          <div className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-13 text-status-danger-fg">
            {operationMessage}
          </div>
        )}
        <EmptyState
          spec={{
            variant: "action",
            iconKey: "action",
            titleKey: "workflowGuideEmptyActionTitle",
            bodyKey: "noOutlineYet",
          }}
          action={
            <button
              type="button"
              className="btn"
              disabled={outlineState.disabled}
              onClick={() => outline.mutate()}
            >
              {outlineState.busy && <Loader2 size={13} className="animate-spin" />}
              {outlineState.label}
            </button>
          }
        />
      </div>
    );
  }

  const writeNextState = taskButtonState({
    label: t.writeNextChapter,
    activeLabel: t.generating,
    active: writingActive,
    submitting: write.isPending,
    disabled: !nextWritableId,
  });
  // 全部顺写不预建后续任务；活动链任务存在时，把尚未入队的 idle 章节作为排队投影展示。
  const chapterChainActive = tasks.some(
    (task) => isActiveTask(task) && task.type === "chapter_writing" && task.payload?.chain === true,
  );
  const chainedQueuedCount = chapterChainActive
    ? chapters.filter((chapter) => chapter.writeState === "idle").length
    : 0;
  const writeAllState = taskButtonState({
    label:
      writableChapters.length > 0
        ? `${t.writeAllChapters} (${writableChapters.length})`
        : t.writeAllChapters,
    activeLabel: t.generating,
    active: writingActive,
    submitting: write.isPending,
    disabled: !nextWritableId,
  });
  const extendState = taskButtonState({
    label: t.extendChapters,
    activeLabel: t.generating,
    active:
      isChapterOutlineTaskActive(tasks, novelId, true, extendN) ||
      isAnyChapterOutlineTaskActive(tasks, novelId),
    submitting: extend.isPending,
  });
  const extractState = taskButtonState({
    label: `${t.extractEvents} (${selectedReadyForExtraction.length})`,
    activeLabel: t.generating,
    active: selectedExtractionActive,
    submitting: extract.isPending,
    disabled: selectedReadyForExtraction.length === 0,
  });

  const chapterWriteActive =
    isActiveGenerationState(c.writeState) || isChapterWritingTaskActive(tasks, c.id);
  const writeChapterState = taskButtonState({
    label: t.writeChapter,
    activeLabel: t.generating,
    active: chapterWriteActive,
    submitting: write.isPending,
    disabled: c.id !== nextWritableId,
  });
  const reworkSubmitState = taskButtonState({
    label: t.reworkChapter,
    activeLabel: t.generating,
    active: chapterWriteActive,
    submitting: write.isPending,
  });

  return (
    <div className="space-y-3">
      {operationNotice && <div className="panel p-3 text-13 text-fg-muted">{operationNotice}</div>}

      {operationMessage && (
        <div className="panel border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg">
          {operationMessage}
        </div>
      )}

      {/* 大纲是流式产出的条目列表，只在真有流时占位，避免和下面的章节表抢空间。 */}
      {isStreaming(outlineStream) && (
        <div className="panel result-surface p-3">
          <StreamingItemList
            items={outlineStream?.items ?? []}
            renderItem={(item) => {
              const row = item as { title?: string; outline?: string };
              return (
                <div>
                  <span className="text-fg">{row.title}</span>
                  {row.outline && <span className="text-fg-subtle"> — {row.outline}</span>}
                </div>
              );
            }}
          />
        </div>
      )}

      <div className="novel-chapter-desk">
        <label className="novel-mobile-directory text-13 text-fg-muted">
          {t.chapters}
          <select className="input" value={c.id} onChange={(event) => selectChapter(event.target.value)}>
            {chapters.map((chapter) => (
              <option key={chapter.id} value={chapter.id}>#{chapter.index + 1} · {chapter.title}</option>
            ))}
          </select>
        </label>
        <article
          className="panel result-surface novel-reader"
          id={`chapter-${c.id}`}
          aria-labelledby="novel-reader-title"
        >
          <header className="novel-reader-heading">
            <span className="text-12 text-fg-muted">#{c.index + 1} / {chapters.length}</span>
            <h2 ref={readerHeading} id="novel-reader-title" tabIndex={-1} className="text-20 font-medium text-fg-heading">
              {c.title}
            </h2>
          </header>
          <ChapterContent
            key={c.id}
            projectId={projectId}
            chapterId={c.id}
            fallback={c.content}
            writeActive={chapterWriteActive}
            sourceFocus={sourceFocus?.chapterId === c.id ? sourceFocus : null}
          />
          {c.outline && (
            <details key={c.id} className="novel-reader-outline text-13" open={!c.wordCount}>
              <summary className="cursor-pointer text-fg-muted">{t.chapterOutline}</summary>
              <p className="result-content mt-2 whitespace-pre-wrap text-12">{c.outline}</p>
            </details>
          )}
          <footer className="novel-reader-tools">
            <div className="novel-chapter-meta text-12 text-fg-muted">
              <span>
                {t.uiWordCount}: {c.wordCount ?? 0}
              </span>
              {canWrite && (
                <span>
                  {t.uiWritingState}
                  <StateChip state={c.writeState} error={c.writeError} showSpinner />
                </span>
              )}
              <span>
                {t.uiExtractionState}
                <StateChip state={c.eventState} error={c.eventError} showSpinner />
              </span>
              {canWrite &&
                (c.writeState === "succeeded" ? (
                  <button
                    type="button"
                    className="btn-ghost btn-xs"
                    disabled={write.isPending || chapterWriteActive}
                    onClick={() => {
                      setReworkText("");
                      setReworkId(reworkId === c.id ? null : c.id);
                    }}
                  >
                    {t.reworkChapter}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-secondary btn-xs"
                    disabled={writeChapterState.disabled}
                    onClick={() => write.mutate({ chapterIds: [c.id] })}
                  >
                    {writeChapterState.busy && <Loader2 size={12} className="animate-spin" />}
                    {writeChapterState.label}
                  </button>
                ))}
            </div>
            {reworkId === c.id && (
              <div className="novel-rework mt-2">
                <input
                  className="input flex-1"
                  aria-label={t.reworkPlaceholder}
                  placeholder={t.reworkPlaceholder}
                  value={reworkText}
                  onChange={(e) => setReworkText(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={reworkSubmitState.disabled}
                  onClick={() =>
                    write.mutate({ chapterIds: [c.id], instruction: reworkText.trim() })
                  }
                >
                  {reworkSubmitState.busy && <Loader2 size={12} className="animate-spin" />}
                  {reworkSubmitState.label}
                </button>
                <button
                  type="button"
                  className="btn-ghost btn-sm"
                  onClick={() => setReworkId(null)}
                >
                  {t.cancel}
                </button>
              </div>
            )}
            <ChapterEventsStream chapterId={c.id} />
          </footer>
        </article>
        <div className="novel-chapter-rail">
          <div className="panel novel-outline p-3">
            <OutlineSidebar
              chapters={chapters.map((chapter) => ({
                id: chapter.id,
                title: chapter.title,
                index: chapter.index,
              }))}
              activeChapterId={c.id}
              onSelect={(id) => selectChapter(id, true)}
              onReorder={(orderedChapterIds) => {
                // 后端要求提交该小说的全部章节 id（数量不符会 400），侧栏回传的正是完整顺序；
                // 失败只提示，不本地重排，避免界面顺序和库里的 `index` 不一致。
                void api(`/api/projects/${projectId}/novel/chapters/reorder`, {
                  method: "POST",
                  json: { orderedChapterIds },
                })
                  .then(() => onChanged())
                  .catch((error) => setOperationMessage(taskSubmissionErrorMessage(error, t)));
              }}
            />
          </div>
          <details
            className="panel novel-memory"
            onToggle={(event) => setShowMemory(event.currentTarget.open)}
          >
            <summary className="cursor-pointer p-3 text-13">{t.storyMemory}</summary>
            {showMemory && <MemoryPanel projectId={projectId} />}
          </details>
          <details className="panel novel-secondary-tools">
            <summary>{t.novelEventsMoreActions}</summary>
              <div className="novel-command">
                {canWrite && (
                  <button
                    type="button"
                    className="btn"
                    disabled={writeNextState.disabled}
                    onClick={() => write.mutate({ next: true })}
                  >
                    {writeNextState.busy && <Loader2 size={13} className="animate-spin" />}
                    {writeNextState.label}
                  </button>
                )}
                {canWrite && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={writeAllState.disabled}
                    onClick={() => write.mutate({ all: true })}
                  >
                    {writeAllState.busy && <Loader2 size={13} className="animate-spin" />}
                    {writeAllState.label}
                  </button>
                )}
                {chapterChainActive && chainedQueuedCount > 0 && (
                  <span className="text-12 text-fg-muted">
                    {t.chapterChainQueued.replace("{count}", String(chainedQueuedCount))}
                  </span>
                )}
                {canWrite && (
                  <div className="novel-extend text-12 text-fg-muted">
                    <label htmlFor="novel-extend-count">{t.uiExtendChaptersCount}</label>
                    <input
                      type="number"
                      id="novel-extend-count"
                      className="input w-16 text-center"
                      min={1}
                      value={extendN}
                      onChange={(e) => setExtendN(Math.max(1, Number(e.target.value)))}
                    />
                    <span className="mr-0.5">{t.uiExtendChaptersUnit}</span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={extendState.disabled}
                      onClick={() => extend.mutate()}
                    >
                      {extendState.busy && <Loader2 size={13} className="animate-spin" />}
                      {extendState.label}
                    </button>
                  </div>
                )}
              </div>
            <fieldset className="novel-extraction-set">
              <legend className="text-13 text-fg-muted">{t.extractEvents}</legend>
              <label className="novel-batch-row">
                <input
                  type="checkbox"
                  checked={allSelected}
                  disabled={selectableIds.length === 0}
                  onChange={(event) => setSelected(event.target.checked ? selectableIds : [])}
                />
                {t.selectAllRows}
              </label>
              <div className="novel-batch-list">
                {chapters.map((chapter) => (
                  <label className="novel-batch-row" key={chapter.id}>
                    <input
                      type="checkbox"
                      checked={selected.includes(chapter.id)}
                      disabled={!selectableIds.includes(chapter.id)}
                      onChange={(event) => setSelected((prev) => event.target.checked
                        ? [...prev, chapter.id]
                        : prev.filter((id) => id !== chapter.id))}
                    />
                    <span>{chapter.title}</span>
                  </label>
                ))}
              </div>
                <div className="novel-command">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={extractState.disabled}
                    onClick={() => void submitExtraction(selectedReadyForExtraction)}
                  >
                    {extractState.busy && <Loader2 size={13} className="animate-spin" />}
                    {extractState.label}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={unextractedReadyIds.length === 0 || extract.isPending}
                    onClick={() => void submitExtraction(unextractedReadyIds)}
                  >
                    {t.novelChaptersExtractAll}
                    {unextractedReadyIds.length > 0 && ` (${unextractedReadyIds.length})`}
                  </button>
                </div>
            </fieldset>
          </details>
        </div>
      </div>
      {dialog}
    </div>
  );
}

/**
 * 展开章节时显示本章事件抽取的实时条目；没有活动流时什么也不渲染。
 *
 * 只订阅 `events:{chapterId}`，不拉数据库；抽取完成后由父组件的失效逻辑刷新真正的事件列表。
 */
function ChapterEventsStream({ chapterId }: { chapterId: string }) {
  const stream = useGenerationStream(`events:${chapterId}`);
  if (!isStreaming(stream)) return null;
  return (
    <StreamingItemList
      items={stream?.items ?? []}
      renderItem={(item) => {
        const row = item as { coreEvent?: string; characters?: string[] };
        return (
          <div>
            <span className="text-fg">{row.coreEvent}</span>
            {row.characters && row.characters.length > 0 && (
              // 流里的角色名用顿号连接，是中文排版习惯，不走 i18n。
              <span className="text-fg-subtle"> （{row.characters.join("、")}）</span>
            )}
          </div>
        );
      }}
    />
  );
}

/**
 * 单章正文的取值顺序：`chapter:{chapterId}` 流 → 拉到的数据库正文 → 列表行里的 `fallback`；都没有就显示 `-`。
 *
 * `staleTime` 取 5 分钟：正文只在重写时变化，展开、收起、切回同一章都不必反复拉取。
 * 有高亮锚点时滚动的是整段正文容器（不是 `<mark>`），要等正文到位才能滚，所以放在 effect 里。
 */
function ChapterContent({
  projectId,
  chapterId,
  fallback,
  writeActive,
  sourceFocus,
}: {
  projectId: string;
  chapterId: string;
  fallback?: string;
  writeActive: boolean;
  sourceFocus: SourceFocus | null;
}) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLParagraphElement>(null);
  const chapter = useQuery({
    queryKey: ["chapter", projectId, chapterId],
    queryFn: () => api<{ chapter: ChapterRow }>(`/api/projects/${projectId}/chapters/${chapterId}`),
    staleTime: 5 * 60_000,
  });
  const stream = useGenerationStream(`chapter:${chapterId}`);
  const wasWriting = useRef(writeActive || isStreaming(stream));
  const writing = writeActive || isStreaming(stream);
  const refetch = chapter.refetch;
  useEffect(() => {
    if (wasWriting.current && !writing) void refetch();
    wasWriting.current = writing;
  }, [writing, refetch]);
  const content = chapter.data?.chapter?.content ?? fallback ?? "";
  useEffect(() => {
    if (!sourceFocus || !contentRef.current || !content) return;
    contentRef.current.querySelector("[data-source-highlight]")?.scrollIntoView?.({ block: "center" });
  }, [content, sourceFocus]);
  // worker 正在输出时直接展示流（只读），别让用户看到过期或空的已提交正文；流结束后回到已提交文本。
  if (isStreaming(stream)) {
    return <StreamingTextView text={stream?.text ?? ""} className="text-15" plain />;
  }
  if (chapter.isLoading && !content) {
    return <LoadingPanel label={t.loading} className="min-h-24" />;
  }
  if ((chapter.isError || (chapter.data && !chapter.data.chapter)) && !content) {
    return (
      <div role="alert" className="space-y-2 text-13 text-fg-muted">
        <p>{t.failedToLoadWorkspace}</p>
        <button type="button" className="btn-ghost" onClick={() => void refetch()}>{t.retry}</button>
      </div>
    );
  }
  return (
    <p ref={contentRef} className="result-content whitespace-pre-wrap text-15 novel-prose">
      {content ? (
        renderSourceFocus(content, sourceFocus)
      ) : (
        <span className="text-fg-subtle">{t.empty}</span>
      )}
    </p>
  );
}

/**
 * 把正文按高亮区间切成三段渲染，中间那段包在 `<mark data-source-highlight>` 里。
 *
 * 下标来自事件表，正文重写后不保证仍在范围内，这里按正文长度夹取；区间语义是 `[start, end)`。
 */
function renderSourceFocus(content: string, focus: SourceFocus | null) {
  if (!focus) return content;
  const start = Math.max(0, Math.min(content.length, focus.start));
  const end = Math.max(start, Math.min(content.length, focus.end));
  return (
    <>
      {content.slice(0, start)}
      <mark
        className="rounded-mark bg-status-warning-soft text-status-warning-fg"
        data-source-highlight
      >
        {content.slice(start, end)}
      </mark>
      {content.slice(end)}
    </>
  );
}

/**
 * 「故事记忆」面板：只读展示长期记忆快照，没有记忆时显示一个占位符。
 *
 * 数据由每章写完后的增量累加而成，本面板不提供编辑；`keyFacts` 的键以
 * `ChapterMemoryDeltaSchema` 为准，缺哪个就少渲染哪一组。
 */
function MemoryPanel({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const memory = useQuery({
    queryKey: ["novelMemory", projectId],
    queryFn: () => api<{ memory: MemoryRow | null }>(`/api/projects/${projectId}/novel/memory`),
  });
  const m = memory.data?.memory;
  if (!m) return <div className="panel p-3 text-12 text-fg-subtle">-</div>;
  const kf = (m.keyFacts ?? {}) as {
    characters?: Record<string, string>;
    openThreads?: string[];
    foreshadow?: string[];
    timeline?: string[];
    canon?: string[];
  };
  const charLines = Object.entries(kf.characters ?? {});
  const factGroups: [string, string[]][] = [
    [t.memoryOpenThreads, kf.openThreads ?? []],
    [t.memoryForeshadow, kf.foreshadow ?? []],
    [t.memoryTimeline, kf.timeline ?? []],
    [t.memoryCanon, kf.canon ?? []],
  ];
  return (
    <div className="panel result-surface result-content space-y-3 p-3 text-12">
      <div>
        <div className="mb-1 text-fg-subtle">{t.memorySynopsis}</div>
        <p className="whitespace-pre-wrap break-words text-fg-muted">{m.rollingSynopsis || "-"}</p>
      </div>
      {charLines.length > 0 && (
        <div>
          <div className="mb-1 text-fg-subtle">{t.memoryCharacters}</div>
          <ul className="space-y-0.5 text-fg-muted">
            {charLines.map(([name, state]) => (
              <li key={name} className="break-words">
                <span className="text-fg-muted">{name}: </span>
                {String(state)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {factGroups.map(
        ([label, items]) =>
          items.length > 0 && (
            <div key={label}>
              <div className="mb-1 text-fg-subtle">{label}</div>
              <ul className="list-disc space-y-0.5 pl-4 text-fg-muted">
                {items.map((it) => (
                  <li key={it} className="break-words">
                    {it}
                  </li>
                ))}
              </ul>
            </div>
          ),
      )}
    </div>
  );
}

// ── 事件 ─────────────────────────────────────────────────────────────────────

/** 事件确认状态徽标的底色与字色，只用语义 token（Dark / Light 同时成立）。 */
const EVENT_STATE_CLASSES: Record<EventRow["confirmState"], string> = {
  pending: "bg-chip text-fg-subtle",
  confirmed: "bg-status-success-soft text-status-success-fg",
  edited: "bg-status-awaiting-soft text-status-awaiting-fg",
  rejected: "bg-status-danger-soft text-status-danger-fg",
};

/**
 * 「事件」sheet：逐条或批量确认、驳回抽取出来的改编事件，并把已确认（含编辑过）的事件送去剧本页。
 *
 * 勾选状态记的是「反选项」而不是选中项：新抽出来的 pending 事件默认全选，不必在数据加载后同步 id。
 * 每条动作都是 PATCH 完立即失效 `["events", projectId]`，不做乐观更新；行级动作经 `runEventAction`
 * 带 pending 锁定与错误呈现（失败写入本 sheet 的 message），批量确认同理，不再静默拒绝。
 * 「跳到原文」用 `evaluateSourceAnchor` 校验区间：有效才跳，陈旧但只有一个匹配时用建议区间。
 */
function EventsSheet({
  projectId,
  events,
  onSourceFocus,
}: {
  projectId: string;
  events: EventRow[];
  /** 跳到章节本体并高亮一段；由父组件切到章节 sheet 完成跳转。 */
  onSourceFocus: (focus: SourceFocus) => void;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  // 送剧本前有 pending 事件时弹覆盖式确认，与应用内其余确认入口保持一致。
  const { confirm, dialog } = useConfirm();
  const [message, setMessage] = useState<string | null>(null);
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const [editedCoreEvent, setEditedCoreEvent] = useState("");
  // 记反选项而不是选中项，这样新抽出来的 pending 事件默认选中，不必在加载时同步 id。
  const [deselectedIds, setDeselectedIds] = useState<Set<string>>(new Set());
  const [confirmingAll, setConfirmingAll] = useState(false);
  /** 折叠的章节分组；默认全部展开。 */
  const [collapsedChapterIds, setCollapsedChapterIds] = useState<Set<string>>(new Set());
  /** 溢出菜单：打开的事件 id 与按触发器位置算出的 fixed 坐标（表格外层 overflow 会裁掉绝对定位）。 */
  const [menu, setMenu] = useState<{ eventId: string; top: number; right: number } | null>(null);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    // 只在菜单与触发器之外按下才关，菜单项自己的点击要先于关闭生效；滚动与缩放会让 fixed 坐标失效，直接关。
    const onDown = (e: MouseEvent) => {
      if (!(e.target as Element | null)?.closest?.("[data-event-menu]")) close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [menu]);

  /** 按章节分组，保持事件原顺序；同章事件即使不相邻也并入同一组。 */
  const eventGroups = (() => {
    const groups = new Map<string, EventRow[]>();
    for (const event of events) {
      const list = groups.get(event.chapterId);
      if (list) list.push(event);
      else groups.set(event.chapterId, [event]);
    }
    return [...groups.entries()].map(([chapterId, list]) => ({ chapterId, events: list }));
  })();

  const pendingIds = events
    .filter((event) => event.confirmState === "pending")
    .map((event) => event.id);
  const selectedPendingIds = pendingIds.filter((id) => !deselectedIds.has(id));
  const allPendingSelected =
    pendingIds.length > 0 && selectedPendingIds.length === pendingIds.length;

  function toggleEventSelected(eventId: string) {
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) next.delete(eventId);
      else next.add(eventId);
      return next;
    });
  }

  function toggleSelectAll() {
    // 全选就是清空反选项；全不选就是把当前所有 pending 都记成反选。
    setDeselectedIds(allPendingSelected ? new Set(pendingIds) : new Set());
  }

  /**
   * 逐条提交确认，等全部完成再清空勾选；`confirmingAll` 期间按钮禁用，避免重复提交。
   *
   * 某一条失败不会撤回其他条已提交的请求，因此成功的那部分不会回滚；失败经 message
   * 呈现（含部分成功语境），不再静默。
   */
  async function confirmSelectedEvents() {
    if (selectedPendingIds.length === 0) return;
    setConfirmingAll(true);
    try {
      await Promise.all(selectedPendingIds.map((eventId) => updateEvent(eventId, "confirm")));
      setDeselectedIds(new Set());
      setMessage(t.novelEventsConfirmedToast.replace("{count}", String(selectedPendingIds.length)));
    } catch (error) {
      setMessage(taskSubmissionErrorMessage(error, t));
    } finally {
      setConfirmingAll(false);
    }
  }

  /**
   * 对单个事件提交动作并立即重新拉取事件表。
   *
   * 成功后清掉本行的编辑态；失败时异常直接向上抛（调用处不 catch），编辑态保留。
   */
  async function updateEvent(
    eventId: string,
    action: "confirm" | "reject" | "unreject" | "edit",
    changes?: { coreEvent?: string },
  ) {
    await api(`/api/projects/${projectId}/events/${eventId}`, {
      method: "PATCH",
      json: { action, ...changes },
    });
    await queryClient.invalidateQueries({ queryKey: ["events", projectId] });
    setEditingEventId(null);
  }

  /**
   * 行级动作的 pending 标记（值为正在提交的事件 id）；同一时刻一行只允许一个在途动作，
   * 且批量确认期间逐行按钮一并禁用。
   */
  const [pendingEventAction, setPendingEventAction] = useState<string | null>(null);

  /**
   * 行级动作包装：pending 锁定防连点，失败经 `taskSubmissionErrorMessage` 写进本 sheet 的
   * message 呈现——不再让 Promise 静默拒绝（2026-09-26 全仓审查）。
   */
  async function runEventAction(
    eventId: string,
    action: "confirm" | "reject" | "unreject" | "edit",
    changes?: { coreEvent?: string },
    successMessage?: string,
  ) {
    if (pendingEventAction !== null || confirmingAll) return;
    setPendingEventAction(eventId);
    try {
      await updateEvent(eventId, action, changes);
      // 与批量确认共用 message 通道；编辑 / 驳回有行内状态变化，不额外提示。
      if (successMessage) setMessage(successMessage);
    } catch (error) {
      setMessage(taskSubmissionErrorMessage(error, t));
    } finally {
      setPendingEventAction(null);
    }
  }

  /**
   * 校验事件上的原文区间并把高亮请求交给父组件。
   *
   * 区间缺失或对不上时只更新提示文案，不跳转；`stale` 且唯一匹配时用匹配位置跳过去。
   */
  function showSource(event: EventRow) {
    const result = evaluateSourceAnchor(
      event.chapterContent ?? "",
      event.sourceStart === null || event.sourceEnd === null
        ? null
        : {
            sourceStart: event.sourceStart,
            sourceEnd: event.sourceEnd,
            sourceQuote: event.sourceQuote,
          },
    );
    const statusMessage =
      result.status === "valid"
        ? `${t.sourceAnchorValid}: ${result.start}-${result.end}`
        : result.status === "missing"
          ? t.sourceAnchorMissing
          : `${t.sourceAnchorStale}: ${result.matches}`;
    setMessage(statusMessage);
    if (result.status === "valid") {
      onSourceFocus({ chapterId: event.chapterId, start: result.start, end: result.end });
    } else if (result.status === "stale" && result.suggestion) {
      onSourceFocus({
        chapterId: event.chapterId,
        start: result.suggestion.start,
        end: result.suggestion.end,
      });
    }
  }

  /**
   * 跳到剧本页并把「只看已确认事件」的意图带在 URL 上；还没确认的 pending 事件时先弹覆盖式确认。
   *
   * 确认走 `useConfirm`（与页面其余确认入口同一交互），跳转本身不改动事件数据。
   */
  async function sendConfirmedEventsToScript() {
    const pending = events.filter((event) => event.confirmState === "pending");
    if (pending.length > 0 && !(await confirm(t.sendPendingConfirm))) return;
    const accepted = events.filter(
      (event) => event.confirmState === "confirmed" || event.confirmState === "edited",
    );
    setMessage(`${t.sendToScript}: ${accepted.length}`);
    router.push(`/p/${projectId}/script?novelEvents=confirmed`);
  }

  const menuEvent = menu ? (events.find((event) => event.id === menu.eventId) ?? null) : null;

  return (
    <div className="space-y-3">
      <div className="panel novel-command">
        {pendingIds.length > 0 ? (
          <label className="flex items-center gap-2 text-12 text-fg-muted">
            <input type="checkbox" checked={allPendingSelected} onChange={toggleSelectAll} />
            <span>
              {t.eventSelectAll} ({selectedPendingIds.length}/{pendingIds.length})
            </span>
          </label>
        ) : (
          <span />
        )}
        <div className="novel-event-actions">
          <button
            type="button"
            className="btn-ghost"
            disabled={selectedPendingIds.length === 0 || confirmingAll}
            onClick={() => void confirmSelectedEvents()}
          >
            {t.eventConfirmAll} ({selectedPendingIds.length})
          </button>
          <button type="button" className="btn" onClick={() => void sendConfirmedEventsToScript()}>
            {t.sendToScript}
          </button>
        </div>
      </div>
      {message && <output className="text-12 text-fg-subtle">{message}</output>}
      {/* 表格外层负责横向滚动：列多，窄屏靠它兜住，不折行。 */}
      <div className="panel result-surface result-structured overflow-x-auto">
        <table className="compact-table w-full text-left text-12">
          <thead className="text-fg-subtle">
            <tr>
              <th className="px-3 py-2 font-medium" aria-label={t.eventSelectAll} />
              {/* 表头全部来自字典（`eventCore` 等），不得改成硬编码文案；列顺序要与下面的单元格一致。
                  章节序号在分组标题里，这里的 `t.events` 列是章内事件序号。 */}
              {[
                t.events,
                t.characters,
                t.eventCore,
                t.plotRelevance,
                t.informationDensity,
                t.durationSecondsShort,
                t.emotionalIntensity,
                t.adaptationValue,
                t.status,
                t.uiActions,
              ].map((h) => (
                <th key={h} className="px-3 py-2 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {eventGroups.map((group) => {
              const head = group.events[0];
              const collapsed = collapsedChapterIds.has(group.chapterId);
              const confirmedCount = group.events.filter(
                (item) => item.confirmState === "confirmed" || item.confirmState === "edited",
              ).length;
              return (
                <Fragment key={group.chapterId}>
                  <tr className="bg-surface">
                    <td colSpan={11} className="px-3 py-1.5">
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 text-left text-13 text-fg"
                        aria-expanded={!collapsed}
                        aria-label={`${collapsed ? t.expandNode : t.collapseNode} #${
                          (head?.chapterIndex ?? 0) + 1
                        } ${head?.chapterTitle ?? ""}`}
                        onClick={() =>
                          setCollapsedChapterIds((prev) => {
                            const next = new Set(prev);
                            if (next.has(group.chapterId)) next.delete(group.chapterId);
                            else next.add(group.chapterId);
                            return next;
                          })
                        }
                      >
                        {collapsed ? (
                          <ChevronRight size={14} aria-hidden />
                        ) : (
                          <ChevronDown size={14} aria-hidden />
                        )}
                        <span className="font-medium">
                          {head?.chapterIndex !== undefined ? `#${head.chapterIndex + 1} ` : ""}
                          {head?.chapterTitle}
                        </span>
                        <span className="text-12 text-fg-subtle">
                          {t.novelEventsGroupSummary
                            .replace("{confirmed}", String(confirmedCount))
                            .replace("{total}", String(group.events.length))}
                        </span>
                      </button>
                    </td>
                  </tr>
                  {!collapsed &&
                    group.events.map((event) => {
                      const busy = pendingEventAction !== null || confirmingAll;
                      const stateKey = `novelEventState_${event.confirmState}` as const;
                      return (
                        <tr key={event.id}>
                          <td className="px-3 py-2">
                            {/* 只有待确认的行可勾选；已确认/已驳回的行不放勾选框。 */}
                            {event.confirmState === "pending" && (
                              <input
                                type="checkbox"
                                checked={!deselectedIds.has(event.id)}
                                onChange={() => toggleEventSelected(event.id)}
                                aria-label={`${t.eventConfirm}: ${event.coreEvent}`}
                              />
                            )}
                          </td>
                          <td className="px-3 py-2 text-fg-subtle">
                            {event.eventIndex !== undefined ? event.eventIndex + 1 : ""}
                          </td>
                          <td className="px-3 py-2">{event.characters.join(", ")}</td>
                          <td className="px-3 py-2 text-fg">
                            {editingEventId === event.id ? (
                              <input
                                className="input min-w-48 px-2 py-1 text-12"
                                value={editedCoreEvent}
                                onChange={(inputEvent) =>
                                  setEditedCoreEvent(inputEvent.target.value)
                                }
                              />
                            ) : (
                              event.coreEvent
                            )}
                          </td>
                          <td className="px-3 py-2">{event.mainPlotRelevance}</td>
                          <td className="px-3 py-2">{event.informationDensity}</td>
                          <td className="px-3 py-2">{event.estimatedDurationSec}</td>
                          <td className="px-3 py-2">{event.emotionalIntensity}</td>
                          <td className="px-3 py-2">{event.adaptationValue}</td>
                          <td className="px-3 py-2">
                            <span
                              className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-12 ${EVENT_STATE_CLASSES[event.confirmState]}`}
                            >
                              {t[stateKey]}
                            </span>
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1">
                              {editingEventId === event.id ? (
                                <>
                                  <button
                                    type="button"
                                    className="btn-ghost btn-xs"
                                    onClick={() =>
                                      void runEventAction(event.id, "edit", {
                                        coreEvent: editedCoreEvent.trim(),
                                      })
                                    }
                                    disabled={!editedCoreEvent.trim() || busy}
                                  >
                                    {t.eventEditSave}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-ghost btn-xs"
                                    onClick={() => setEditingEventId(null)}
                                  >
                                    {t.cancel}
                                  </button>
                                </>
                              ) : (
                                <>
                                  {/* 唯一的主操作随状态切换；「撤销确认」与「恢复」都走服务端 `unreject`
                                      （回到 pending 并清空 confirmedAt），不新增事件 API。 */}
                                  {event.confirmState === "pending" && (
                                    <button
                                      type="button"
                                      className="btn-ghost btn-xs"
                                      disabled={busy}
                                      onClick={() =>
                                        void runEventAction(
                                          event.id,
                                          "confirm",
                                          undefined,
                                          t.novelEventConfirmedToast,
                                        )
                                      }
                                    >
                                      {t.eventConfirm}
                                    </button>
                                  )}
                                  {(event.confirmState === "confirmed" ||
                                    event.confirmState === "edited") && (
                                    <button
                                      type="button"
                                      className="btn-ghost btn-xs"
                                      disabled={busy}
                                      onClick={() =>
                                        void runEventAction(
                                          event.id,
                                          "unreject",
                                          undefined,
                                          t.novelEventUndoneToast,
                                        )
                                      }
                                    >
                                      {t.novelEventUnconfirm}
                                    </button>
                                  )}
                                  {event.confirmState === "rejected" && (
                                    <button
                                      type="button"
                                      className="btn-ghost btn-xs"
                                      disabled={busy}
                                      onClick={() =>
                                        void runEventAction(
                                          event.id,
                                          "unreject",
                                          undefined,
                                          t.novelEventRestoredToast,
                                        )
                                      }
                                    >
                                      {t.novelEventRestore}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="btn-ghost btn-xs"
                                    aria-label={t.novelEventsMoreActions}
                                    aria-haspopup="menu"
                                    aria-expanded={menu?.eventId === event.id}
                                    data-event-menu
                                    onClick={(clickEvent) => {
                                      if (menu?.eventId === event.id) {
                                        setMenu(null);
                                        return;
                                      }
                                      const rect = clickEvent.currentTarget.getBoundingClientRect();
                                      setMenu({
                                        eventId: event.id,
                                        top: rect.bottom + 4,
                                        right: window.innerWidth - rect.right,
                                      });
                                    }}
                                  >
                                    <MoreHorizontal size={14} aria-hidden />
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                </Fragment>
              );
            })}
            {events.length === 0 && (
              <tr>
                {/* 表头 10 列 + 勾选列 = 11。 */}
                <td colSpan={11} className="px-3 py-6 text-center text-fg-subtle">
                  {t.empty}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {menuEvent && menu && (
        <div
          role="menu"
          data-event-menu
          className="popover z-menu fixed flex min-w-40 flex-col"
          style={{ top: menu.top, right: menu.right }}
        >
          <button
            type="button"
            role="menuitem"
            className="btn-ghost btn-xs justify-start"
            onClick={() => {
              setMenu(null);
              setEditingEventId(menuEvent.id);
              setEditedCoreEvent(menuEvent.coreEvent);
            }}
          >
            {t.eventEdit}
          </button>
          {menuEvent.confirmState !== "rejected" && (
            <button
              type="button"
              role="menuitem"
              className="btn-ghost btn-xs justify-start"
              disabled={pendingEventAction !== null || confirmingAll}
              onClick={() => {
                setMenu(null);
                void runEventAction(menuEvent.id, "reject");
              }}
            >
              {t.eventReject}
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="btn-ghost btn-xs justify-start"
            // 没有原文区间就没法定位，直接禁用。
            disabled={menuEvent.sourceStart === null || menuEvent.sourceEnd === null}
            onClick={() => {
              setMenu(null);
              showSource(menuEvent);
            }}
          >
            {t.sourceAnchorJump}
          </button>
        </div>
      )}
      {dialog}
    </div>
  );
}

// ── 共享部分 ───────────────────────────────────────────────────────────────────

/** 设置页的只读「标签 + 值」行，标签列固定 7rem 宽。 */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="w-28 shrink-0 text-fg-subtle">{label}</span>
      <span className="text-fg">{children}</span>
    </div>
  );
}
