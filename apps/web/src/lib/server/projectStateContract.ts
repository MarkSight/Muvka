/**
 * `read_project_state` 的确定性读契约助手：把「模型自己从原始行推断状态」换成显式、无歧义的信号，
 * 消灭一类「智能体读错项目状态」的 bug——同一件事上一轮说缺失、下一轮又说有，或者已建的分集看起来没写。
 * 逻辑保持纯函数、不碰数据库，既好测，也不会随读取层改动而漂移。
 */

/**
 * 分集行的读入形状。
 *
 * `extractState` 是素材抽取的生命周期状态，不是「剧本正文写没写」的信号：模型曾看到
 * `extractState: "idle"` 就断言「没有剧本内容」。摘要因此去掉体积大的正文，换成显式的
 * `hasContent` / `contentChars`，让「分集行存在」与「有可拍摄的剧本」不再被混为一谈。
 */
export interface EpisodeSummaryInput {
  id: string;
  episode: number;
  name: string;
  extractState: string;
  version: number;
  updatedAt: number;
  /** 完整剧本正文；只用来推导 `hasContent`，随后丢弃。 */
  content: string;
}

/** 分集摘要：不含正文，只带推导出的 `hasContent` 与 `contentChars`。 */
export interface EpisodeSummary {
  id: string;
  episode: number;
  name: string;
  /** 素材抽取的生命周期状态；与 `hasContent` 无关。 */
  extractState: string;
  version: number;
  updatedAt: number;
  /** 存在可拍摄的剧本正文时为 true；与 `extractState` 相互独立。 */
  hasContent: boolean;
  /** 正文去首尾空白后的字符数；0 表示没有正文。 */
  contentChars: number;
}

/** 把一行分集压成摘要：保留元数据，正文折算成 `hasContent` 与 `contentChars`。 */
export function summarizeEpisodeRow({ content, ...rest }: EpisodeSummaryInput): EpisodeSummary {
  const trimmed = (content ?? "").trim();
  return { ...rest, hasContent: trimmed.length > 0, contentChars: trimmed.length };
}

/** 批量版本：逐行调用 {@link summarizeEpisodeRow}，保持输入顺序。 */
export function summarizeEpisodeRows(rows: EpisodeSummaryInput[]): EpisodeSummary[] {
  return rows.map(summarizeEpisodeRow);
}

/**
 * 策略没有独立工作区：分集决策、删减策略与付费卡点都内嵌在 skeleton 里。模型读 kind=strategy
 * 拿到空结果时，返回裸 `null` 会让它宣称「改编策略缺失」，所以这里把它指向 skeleton。
 */
export const STRATEGY_EMBEDDED_NOTE =
  "改编策略不是独立工作区：分集决策、删减策略、付费卡点都内嵌在 skeleton 工作区中。" +
  "请读取 script_workspace kind=skeleton 查看，不要据此判断改编策略缺失。" +
  " (No standalone strategy workspace — the adaptation strategy is embedded in the skeleton; read kind=skeleton.)";

/**
 * 消解一次空的 kind=strategy 读取。
 *
 * `skeletonExists` 为真时返回带说明的 `{ value: null, note }`，调用方应按「没有独立策略」返回；
 * 返回 `null` 表示 skeleton 也不存在，调用方沿用原来的空结果。
 */
export function strategyFallback(skeletonExists: boolean): { value: null; note: string } | null {
  return skeletonExists ? { value: null, note: STRATEGY_EMBEDDED_NOTE } : null;
}

/**
 * 上下文裁剪用的任务行：只读状态与创建时间，不碰 `payload`。
 *
 * 背景：kind=tasks 曾返回项目的全部任务历史，每行带自己的 `payload` blob，随项目寿命无界增长。
 * 实测一个累计 66 条任务的项目单次工具结果约 207KB，同一轮里智能体读了两次，一次约 429KB 的模型调用中
 * 约 415KB 来自这对结果，是当时最大的成本项，而不是 system prompt 或某个技能注入的说明。
 * 智能体需要看全仍在飞的任务，已终结的只需要最近一段历史——更老的终结行对它下一步动作没有可操作性。
 */
export interface TaskRowForContextCap {
  state: string;
  createdAt: number;
}

/** 已终结任务在活动集合之外额外保留的最近条数；20 没有外部契约来源，是压住工具结果体积的经验上限。 */
export const TASK_CONTEXT_RECENT_TERMINAL_CAP = 20;

/**
 * 裁剪任务行：保留全部活动任务 + 最近 20 条已终结任务，按 `createdAt` 升序返回。
 *
 * 泛型只要求有 `state` 与 `createdAt`，传完整任务行也可以；输出顺序与输入顺序无关。
 */
export function capTaskRowsForAgentContext<T extends TaskRowForContextCap>(rows: T[]): T[] {
  const isActive = (row: T) => row.state === "pending" || row.state === "running";
  const active = rows.filter(isActive);
  const recentTerminal = rows
    .filter((row) => !isActive(row))
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, TASK_CONTEXT_RECENT_TERMINAL_CAP);
  return [...active, ...recentTerminal].sort((a, b) => a.createdAt - b.createdAt);
}

// ── 可增长列表的有界读取 ─────────────────────────────────────────────

/**
 * 一次未显式分页的列表读默认返回多少行。
 *
 * 没有外部契约规定这个数字，它压的是「一次工具结果占多少上下文」：章与事件在长篇小说里会随写作
 * 无界增长（2026-10-11 容量事故里 `chapter_events` 单次读把整章正文按事件重复了一遍），
 * 一次几百行的表格读已经远超模型当轮决策所需。超过这个行数就截断并给出 `nextOffset`。
 */
export const DEFAULT_STATE_PAGE_ITEMS = 200;

/** 显式分页允许的最大页长：再大就等于没有分页，模型只能靠自动截断。 */
export const MAX_STATE_PAGE_ITEMS = 1000;

/** 自动截断时附在结果里的说明：告诉模型这是被截断的一页，以及怎么继续读。 */
export const STATE_PAGE_TRUNCATED_WARNING =
  "Result truncated to one page. Read the next page with query { offset: nextOffset }.";

/** 分页信封：列表读的统一形状，`total` 是未经截断的真实行数。 */
export interface PagedList<T> {
  items: T[];
  total: number;
  /** 行内字段顺序（第一行的键）；只在有行时出现。 */
  keys?: string[];
  /** 下一页的 offset；末页或空页为 `undefined`。 */
  nextOffset?: number;
  /** 被截断时的说明；整页读完时为 `undefined`。 */
  warning?: string;
}

/** 解析后的一次分页请求；`explicit` 表示调用方自己传了 `offset` 或 `limit`。 */
export interface ListPageRequest {
  offset: number;
  limit: number;
  explicit: boolean;
}

/**
 * 解析 `query.offset` / `query.limit`：非法值收敛到安全值而不是报错。
 *
 * 这两个字段由模型填，报错只会让它再猜一次；负数按 0、非法 limit 按默认页长处理，
 * 超出上限夹到 {@link MAX_STATE_PAGE_ITEMS}，任何输入都能读出一个有界的页。
 */
export function parseListPageRequest(query: Record<string, unknown> | undefined): ListPageRequest {
  const rawOffset = query?.offset;
  const rawLimit = query?.limit;
  const explicit = rawOffset !== undefined || rawLimit !== undefined;
  const offset =
    typeof rawOffset === "number" && Number.isSafeInteger(rawOffset) && rawOffset > 0
      ? rawOffset
      : 0;
  const limit =
    typeof rawLimit === "number" && Number.isSafeInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, MAX_STATE_PAGE_ITEMS)
      : DEFAULT_STATE_PAGE_ITEMS;
  return { offset, limit, explicit };
}

/**
 * 把整表读出的行切成一页；`total` 是真实行数，便于模型判断还有多少没读。
 *
 * 自动截断（调用方没传分页参数）与显式分页都会被截断，区别只在模型是否已经知道要分页；
 * 两种情况下都给出 `nextOffset`，模型据此决定读完还是就此停手。
 * 已经由 SQL 分页的读路径用 {@link offsetPageView}，不能把 `offset` 再切一次。
 */
export function listPageView<T>(rows: T[], request: ListPageRequest): PagedList<T> {
  return buildPage(
    rows.slice(request.offset, request.offset + request.limit),
    request,
    rows.length,
  );
}

/**
 * 组装一页；`page` 是已经切好的行，`offset` 是它在整表里的起点。
 *
 * SQL 分页的读路径只取了一页，拿不到整表行数，所以 `total` 由调用方单独数（见
 * `countProjectChapterEvents`）；`nextOffset` 与是否还有下一页都由 `total` 决定。
 */
export function offsetPageView<T>(
  page: T[],
  details: { offset: number; limit: number; total: number },
): PagedList<T> {
  return buildPage(page, details, details.total);
}

/** `listPageView` 与 `offsetPageView` 共用的信封组装：只决定 keys 与是否给出下一页。 */
function buildPage<T>(
  items: T[],
  details: { offset: number; limit: number },
  total: number,
): PagedList<T> {
  const hasMore = details.offset + items.length < total;
  const keys =
    items.length > 0 && isPlainObject(items[0]) ? Object.keys(items[0] as object) : undefined;
  return {
    items,
    total,
    ...(keys ? { keys } : {}),
    ...(hasMore ? { nextOffset: details.offset + items.length } : {}),
    ...(hasMore ? { warning: STATE_PAGE_TRUNCATED_WARNING } : {}),
  };
}

/** 只在对象（非数组、非 null）上取键；用于 `listPageView` 的 `keys`。 */
function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 收窄版的 {@link isPlainObject}：返回类型谓词，供需要按属性名取值的地方用过之后再访问字段。
 * 与上面那个判同一个条件，只是给 TypeScript 提供窄化信息。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}

// ── 骨架工作区的有界读取 ─────────────────────────────────────────────

/**
 * 骨架工作区的 `structured` 是分段生成的检查点，不是给人读的文档。
 *
 * 背景（2026-11 改编策略生成上下文超限）：`structured.skeletonGeneration.steps[]` 保存着每个分段的
 * 完整生成文本，包含全部逐集正文。实测一个 30 集项目这份检查点 1.03M 字符，而正文 `content` 只有
 * 74K；模型照 SKILL.md 读一次 `script_workspace kind=skeleton` 就吃掉了 100 万 token 的窗口，
 * 下一次调用直接被 provider 以 `context_length_exceeded` 拒绝，改编策略任务整轮失败。
 *
 * 所以读路径只回目录（哪些段、每段多大），正文按段分页取；模型要细节就显式翻页。
 */
export interface SkeletonStepSummary {
  key: string;
  kind: string;
  /** 该段正文的字符数（Unicode 码点）；模型据此判断值不值得翻页。 */
  characters: number;
  /** 分段生成时分配到的集号；只有分集段有。 */
  episodes?: number[];
  /** 本段引用的章节 id 来源；只有规划/分配段有。 */
  episodeSources?: unknown;
}

/** 骨架工作区里被投影掉的检查点字段名；其余 `structured` 字段原样透传。 */
const SKELETON_PROGRESS_FIELD = "skeletonGeneration";

/** 一次按段读取的最大页长（Unicode 码点）；与骨架生成阶段的 `SKELETON_READ_CHARACTERS` 同量级。 */
export const MAX_SKELETON_STEP_PAGE_CHARS = 4000;

/** 未显式给 `limit` 时的一页长度；给得再小也不会低于 1。 */
export const DEFAULT_SKELETON_STEP_PAGE_CHARS = 2000;

/**
 * 把骨架工作区行压成有界摘要：正文 `content` 保留，`structured.skeletonGeneration` 换成目录。
 *
 * 契约：
 *   1. 除 `skeletonGeneration` 外的 `structured` 字段一律原样保留（别的 owner 可能往里放东西）；
 *   2. `skeletonGeneration` 只留进度元数据 + 分段目录，`steps[].content` 与 `steps[].episodes[].content`
 *      不进结果——这是体积的来源；
 *   3. 没有可解析的检查点时按原样返回，不改写未知形状。
 */
export function summarizeSkeletonWorkspace<
  T extends {
    content?: string;
    structured?: Record<string, unknown> | null;
  },
>(row: T): T & { stepCatalog?: SkeletonStepSummary[]; stepsChars?: number } {
  const structured = row.structured;
  if (!isRecord(structured)) return row;
  const progress = structured[SKELETON_PROGRESS_FIELD];
  if (!isRecord(progress)) return row;

  const steps = Array.isArray(progress.steps) ? progress.steps : [];
  const catalog: SkeletonStepSummary[] = [];
  let stepsChars = 0;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    const content = typeof step.content === "string" ? step.content : "";
    const episodes = Array.isArray(step.episodes) ? step.episodes : [];
    // 分集段的正文在 `episodes[].content` 里，`content` 可能为空；两者都要计入体积。
    let characters = Array.from(content).length;
    for (const episode of episodes) {
      if (isRecord(episode) && typeof episode.content === "string")
        characters += Array.from(episode.content).length;
    }
    stepsChars += characters;
    catalog.push({
      key: String(step.key ?? ""),
      kind: String(step.kind ?? ""),
      characters,
      ...(episodes.length > 0
        ? {
            episodes: episodes
              .map((episode) =>
                isRecord(episode) && typeof episode.episode === "number" ? episode.episode : null,
              )
              .filter((value): value is number => value !== null),
          }
        : {}),
      ...(step.episodeSources === undefined ? {} : { episodeSources: step.episodeSources }),
    });
  }

  const {
    steps: _steps,
    // 以下三项都随分段/集数无界增长，目录里用不到：
    // `stages` 是分段清单（每段带 refs），`attempts` 是段级重试记录。
    stages: _stages,
    attempts: _attempts,
    ...progressMeta
  } = progress as Record<string, unknown>;
  return {
    ...row,
    structured: {
      ...structured,
      [SKELETON_PROGRESS_FIELD]: { ...progressMeta, stepCount: catalog.length },
    },
    stepCatalog: catalog,
    stepsChars,
  } as T & { stepCatalog?: SkeletonStepSummary[]; stepsChars?: number };
}

/** 一次按段读取的结果：`chunks` 是该段正文切出的页，`total` 是该段总字符数。 */
export interface SkeletonStepPage {
  stepKey: string;
  chars: string[];
  total: number;
  nextOffset: number | null;
}

/**
 * 按 `stepKey` 取一段骨架正文并切页。
 *
 * 与骨架生成阶段的读取契约（`skeletonGeneration.ts` 的 `stateOverride.read`）保持同一口径：
 * 按 Unicode 码点计、返回 `nextOffset`（`null` 表示读完）；分集段的正文按集顺序拼接。
 * 页长上限见 {@link MAX_SKELETON_STEP_PAGE_CHARS}，调用方传更大也只给一页。
 * `stepKey` 不存在返回 `null`，由调用方决定报错还是退回目录。
 */
export function skeletonStepPage(
  structured: Record<string, unknown> | null | undefined,
  stepKey: string,
  page: { offset: number; limit: number },
): SkeletonStepPage | null {
  if (!isRecord(structured)) return null;
  const progress = structured[SKELETON_PROGRESS_FIELD];
  if (!isRecord(progress)) return null;
  const steps = Array.isArray(progress.steps) ? progress.steps : [];
  const step = steps.find(
    (candidate): candidate is Record<string, unknown> =>
      isRecord(candidate) && candidate.key === stepKey,
  );
  if (!step) return null;

  const episodes = Array.isArray(step.episodes) ? step.episodes : [];
  const text =
    episodes.length > 0
      ? episodes
          .map((episode) =>
            isRecord(episode) && typeof episode.content === "string" ? episode.content : "",
          )
          .join("\n\n")
      : typeof step.content === "string"
        ? step.content
        : "";

  const offset = Math.max(0, Math.trunc(page.offset) || 0);
  const limit = Math.max(1, Math.min(Math.trunc(page.limit) || 0, MAX_SKELETON_STEP_PAGE_CHARS));
  const chars = Array.from(text);
  const end = Math.min(chars.length, offset + limit);
  return {
    stepKey,
    chars: chars.slice(offset, end),
    total: chars.length,
    nextOffset: end < chars.length ? end : null,
  };
}
