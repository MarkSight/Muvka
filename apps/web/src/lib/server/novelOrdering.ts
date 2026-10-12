/**
 * 章与章节事件的排序与写入：把「故事顺序」固化成可重复读取的顺序，所有写路径都在事务里维护它。
 *
 * 数据通道：novel/events 路由与 agent 工具 → 本模块 → `chapterEvents`（`order` 列）与 `chapters`
 * （`index` 列，只读）。
 *
 * 不变量：
 *   1. 章内 `order` 从 0 起连续无洞；插入、移动、删除后都要重排。`events_chapter_order_unique`
 *      是 (chapterId, order) 唯一索引，所以重排必须走「先写负数占位、再写最终序号」两趟；
 *   2. 事件行的 `chapterTitle` 由库里的章标题反范式得到，不接受调用方传入；
 *   3. 所有查询都带 `projectId`，跨项目引用按 `chapter_not_found` / `event_not_found` 拒绝。
 *
 * 边界：不鉴权，`projectId` 必须已由上层授权；排序只认 `chapters.index`，不读小说表。
 */
import { type MarkArtLandDb, chapterEvents, chapters } from "@markartland/db";
import { newId } from "@markartland/shared";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

/** 事务对象类型，从 `MarkArtLandDb.transaction` 的回调参数反推。 */
type DbTransaction = Parameters<Parameters<MarkArtLandDb["transaction"]>[0]>[0];
/** 两个写路径共用：内部函数既接受根连接，也接受事务。 */
type NovelDb = MarkArtLandDb | DbTransaction;

/** 事件写入输入：`coreEvent` 必填，其余按表列可选；带 `id` 是更新/移动，不带是新建。 */
export type ChapterEventWriteInput = Partial<typeof chapterEvents.$inferInsert> & {
  coreEvent: string;
};

/** 读取结果：`chapterIndex` 来自 join 的章，`eventIndex` 就是章内 `order`。 */
export type OrderedChapterEvent = typeof chapterEvents.$inferSelect & {
  chapterIndex: number;
  eventIndex: number;
};

/**
 * 读出项目全部章节事件，按 (章序号, 章内 order, 事件 id) 排序。
 *
 * 第三个排序键 id 是并列 order 的兜底，保证同一份数据每次读出的顺序一致。
 */
export function selectChapterEventsInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
): OrderedChapterEvent[] {
  return db
    .select({
      id: chapterEvents.id,
      projectId: chapterEvents.projectId,
      chapterId: chapterEvents.chapterId,
      order: chapterEvents.order,
      chapterTitle: chapterEvents.chapterTitle,
      chapterContent: chapters.content,
      characters: chapterEvents.characters,
      coreEvent: chapterEvents.coreEvent,
      mainPlotRelevance: chapterEvents.mainPlotRelevance,
      informationDensity: chapterEvents.informationDensity,
      estimatedDurationSec: chapterEvents.estimatedDurationSec,
      emotionalIntensity: chapterEvents.emotionalIntensity,
      adaptationValue: chapterEvents.adaptationValue,
      notes: chapterEvents.notes,
      sourceStart: chapterEvents.sourceStart,
      sourceEnd: chapterEvents.sourceEnd,
      sourceQuote: chapterEvents.sourceQuote,
      confirmState: chapterEvents.confirmState,
      confirmedAt: chapterEvents.confirmedAt,
      chapterIndex: chapters.index,
      eventIndex: chapterEvents.order,
    })
    .from(chapterEvents)
    .innerJoin(chapters, eq(chapters.id, chapterEvents.chapterId))
    .where(eq(chapterEvents.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
}

/**
 * Agent 读事件表用的窄投影：只取当轮决策需要的字段，顺序与
 * {@link selectChapterEventsInStoryOrder} 一致（章序号 → 章内 order → 事件 id）。
 *
 * 刻意不返回 `chapters.content`：事件行的读写路径都不需要整章原文，而按事件重复整章正文会让
 * 单次工具结果随长篇写作无界增长（见 docs/fixlog/2026-10-11-model-input-capacity-guard.md）。
 * 需要原文的调用方按 `chapters` 分页取正文。
 * 分页在 SQL 里完成（`limit`/`offset`）：整表读出来再切会先把大结果物化进内存。
 */
export interface AgentChapterEvent {
  id: string;
  chapterId: string;
  chapterIndex: number;
  /** 章内序号，从 0 起。 */
  eventIndex: number;
  chapterTitle: string;
  characters: string[];
  coreEvent: string;
  mainPlotRelevance: number;
  informationDensity: number;
  estimatedDurationSec: number;
  emotionalIntensity: number;
  adaptationValue: number;
  notes: string;
  sourceStart: number | null;
  sourceEnd: number | null;
  sourceQuote: string;
  confirmState: string;
}

/**
 * 项目事件表的窄投影分页读；`limit`/`offset` 缺省时读全表，由调用方决定页边界。
 *
 * 排序与 {@link selectChapterEventsInStoryOrder} 同一口径，第三个键（事件 id）保证并列 `order`
 * 每次读出顺序一致——分页必须建立在稳定顺序上，否则 `nextOffset` 会漏行或重复行。
 */
export function selectChapterEventsForAgent(
  db: MarkArtLandDb,
  projectId: string,
  page: { limit?: number; offset?: number } = {},
): AgentChapterEvent[] {
  const query = db
    .select({
      id: chapterEvents.id,
      chapterId: chapterEvents.chapterId,
      chapterIndex: chapters.index,
      eventIndex: chapterEvents.order,
      chapterTitle: chapterEvents.chapterTitle,
      characters: chapterEvents.characters,
      coreEvent: chapterEvents.coreEvent,
      mainPlotRelevance: chapterEvents.mainPlotRelevance,
      informationDensity: chapterEvents.informationDensity,
      estimatedDurationSec: chapterEvents.estimatedDurationSec,
      emotionalIntensity: chapterEvents.emotionalIntensity,
      adaptationValue: chapterEvents.adaptationValue,
      notes: chapterEvents.notes,
      sourceStart: chapterEvents.sourceStart,
      sourceEnd: chapterEvents.sourceEnd,
      sourceQuote: chapterEvents.sourceQuote,
      confirmState: chapterEvents.confirmState,
    })
    .from(chapterEvents)
    .innerJoin(chapters, eq(chapters.id, chapterEvents.chapterId))
    .where(eq(chapterEvents.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapterEvents.order), asc(chapterEvents.id));
  const limited = page.limit === undefined ? query : query.limit(page.limit);
  return (page.offset === undefined ? limited : limited.offset(page.offset)).all();
}

/**
 * 项目事件总数：分页读要给出未截断的真实行数，而 SQL 侧的 `limit` 拿不到这个数。
 *
 * 与 {@link selectChapterEventsForAgent} 同一过滤口径（只按 `projectId`），否则 `total` 与页内容
 * 会互相矛盾。
 */
export function countProjectChapterEvents(db: MarkArtLandDb, projectId: string): number {
  return (
    db
      .select({ count: sql<number>`count(*)` })
      .from(chapterEvents)
      .where(eq(chapterEvents.projectId, projectId))
      .get()?.count ?? 0
  );
}

/**
 * 整章替换：删掉该章现有事件，再按入参下标重写 `order`（0 起连续）。
 * 一个事务内完成，并校验 (projectId, chapterId) 归属；章不属于项目时抛 `chapter_not_found`
 * 且不删任何行。返回新事件 id，顺序与入参一致。
 */
export function replaceChapterEventsForChapter(
  db: MarkArtLandDb,
  projectId: string,
  chapterId: string,
  events: ChapterEventWriteInput[],
): string[] {
  return db.transaction((tx) => {
    const chapter = requireProjectChapter(tx, projectId, chapterId);
    tx.delete(chapterEvents)
      .where(and(eq(chapterEvents.projectId, projectId), eq(chapterEvents.chapterId, chapterId)))
      .run();
    return events.map((event, order) => {
      const id = event.id ?? newId("evt");
      tx.insert(chapterEvents)
        .values(eventValues(projectId, chapter, event, id, order))
        .run();
      return id;
    });
  });
}

/** 逐条 upsert 事件（同一事务）：带 id 更新、可换章，不带 id 新建；顺序由每条自己的 `order` 决定。 */
export function upsertChapterEventsInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
  events: ChapterEventWriteInput[],
): string[] {
  return db.transaction((tx) => events.map((event) => upsertOneChapterEvent(tx, projectId, event)));
}

/**
 * 项目级替换：先清空该项目全部事件，再逐条 upsert。任何一条的章不合法都整笔回滚
 * （测试用「一条合法 + 一条非法」验证），不会留下被清空的项目。
 */
export function replaceProjectChapterEvents(
  db: MarkArtLandDb,
  projectId: string,
  events: ChapterEventWriteInput[],
): string[] {
  return db.transaction((tx) => {
    tx.delete(chapterEvents).where(eq(chapterEvents.projectId, projectId)).run();
    return events.map((event) => upsertOneChapterEvent(tx, projectId, event));
  });
}

/**
 * 删除指定事件（按 id 列表或整章），并把受影响章的剩余事件重排成 0 起连续。
 *
 * 两个条件互斥：非空 `ids` 优先按 id 删，否则按 `chapterId` 删整章，都没有则什么都不做返回 0。
 * 返回删除行数；重排只发生在真的删过行的章上。
 */
export function deleteChapterEventsAndResequence(
  db: MarkArtLandDb,
  projectId: string,
  target: { ids?: string[]; chapterId?: string },
): number {
  return db.transaction((tx) => {
    const ids = target.ids ?? [];
    const rows =
      ids.length > 0
        ? tx
            .select({ id: chapterEvents.id, chapterId: chapterEvents.chapterId })
            .from(chapterEvents)
            .where(and(eq(chapterEvents.projectId, projectId), inArray(chapterEvents.id, ids)))
            .all()
        : target.chapterId
          ? tx
              .select({ id: chapterEvents.id, chapterId: chapterEvents.chapterId })
              .from(chapterEvents)
              .where(
                and(
                  eq(chapterEvents.projectId, projectId),
                  eq(chapterEvents.chapterId, target.chapterId),
                ),
              )
              .all()
          : [];
    if (rows.length === 0) return 0;
    tx.delete(chapterEvents)
      .where(
        and(
          eq(chapterEvents.projectId, projectId),
          inArray(
            chapterEvents.id,
            rows.map((row) => row.id),
          ),
        ),
      )
      .run();
    for (const chapterId of new Set(rows.map((row) => row.chapterId))) {
      resequenceChapterEvents(tx, projectId, chapterId);
    }
    return rows.length;
  });
}

/**
 * 单条事件的 upsert：校验章归属 → 事件已存在就先删再按新位置插回 → 重排章内顺序。
 *
 * 用「先删后插」是为了让重排能走两次遍历（负数占位 → 最终序号），绕开 (chapterId, order)
 * 唯一索引。`event.order` 是期望位置，越界会夹到 [0, 兄弟数]；不给就排到章尾。
 * 事件存在但属于别的项目时抛 `event_not_found`。
 */
function upsertOneChapterEvent(
  db: NovelDb,
  projectId: string,
  event: ChapterEventWriteInput,
): string {
  // 章必填：事件要按章序号排序，没有章的孤儿行读不出来。
  const chapterId = event.chapterId?.trim();
  if (!chapterId) throw new Error("chapter_not_found");
  const chapter = requireProjectChapter(db, projectId, chapterId);
  const id = event.id ?? newId("evt");
  const found = db.select().from(chapterEvents).where(eq(chapterEvents.id, id)).get();
  if (found && found.projectId !== projectId) throw new Error("event_not_found");

  // 更新时先删旧行再插回，位置变化不会撞唯一索引。
  if (found) {
    db.delete(chapterEvents).where(eq(chapterEvents.id, id)).run();
    // 换了章：原章的序号出现空洞，先压实原章。
    if (found.chapterId !== chapterId) {
      resequenceChapterEvents(db, projectId, found.chapterId);
    }
  }

  const siblings = db
    .select({ id: chapterEvents.id })
    .from(chapterEvents)
    .where(and(eq(chapterEvents.projectId, projectId), eq(chapterEvents.chapterId, chapterId)))
    .orderBy(asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
  // `order` 非法时排到章尾；合法时夹在 [0, 兄弟数] 内，插入位置不会越界。
  const requested = event.order;
  const position =
    typeof requested === "number" && Number.isInteger(requested)
      ? Math.max(0, Math.min(requested, siblings.length))
      : siblings.length;

  setTemporaryOrders(
    db,
    siblings.map((row) => row.id),
  );
  const merged = { ...found, ...event };
  db.insert(chapterEvents)
    .values(eventValues(projectId, chapter, merged, id, position))
    .run();
  const orderedIds = siblings.map((row) => row.id);
  orderedIds.splice(position, 0, id);
  setFinalOrders(db, orderedIds);
  return id;
}

/** 取章并要求属于该项目；同时读出标题与序号——标题要反范式写进事件行，序号用于故事排序。 */
function requireProjectChapter(db: NovelDb, projectId: string, chapterId: string) {
  const chapter = db
    .select({ id: chapters.id, title: chapters.title, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), eq(chapters.id, chapterId)))
    .get();
  if (!chapter) throw new Error("chapter_not_found");
  return chapter;
}

/**
 * 把写入输入规整成插入值：数值列强制为 number（缺失按 0），`estimatedDurationSec` 取非负整数
 * 且单位是秒；`chapterTitle` 一律用库里的章标题，忽略调用方传入。
 *
 * 覆盖行为：输入里的 `confirmState`/`confirmedAt` 会被重置为待确认——事件内容变了，
 * 上一次的人工确认就不再成立。
 */
function eventValues(
  projectId: string,
  chapter: { id: string; title: string },
  event: ChapterEventWriteInput,
  id: string,
  order: number,
): typeof chapterEvents.$inferInsert {
  return {
    id,
    projectId,
    chapterId: chapter.id,
    order,
    chapterTitle: chapter.title,
    characters: Array.isArray(event.characters) ? event.characters : [],
    coreEvent: String(event.coreEvent ?? ""),
    mainPlotRelevance: Number(event.mainPlotRelevance ?? 0),
    informationDensity: Number(event.informationDensity ?? 0),
    estimatedDurationSec: Math.max(0, Math.round(Number(event.estimatedDurationSec ?? 0))),
    emotionalIntensity: Number(event.emotionalIntensity ?? 0),
    adaptationValue: Number(event.adaptationValue ?? 0),
    notes: String(event.notes ?? ""),
    sourceStart: event.sourceStart ?? null,
    sourceEnd: event.sourceEnd ?? null,
    sourceQuote: String(event.sourceQuote ?? ""),
    confirmState: "pending",
    confirmedAt: null,
  };
}

/**
 * 把一章的事件序号压实成 0 起连续。两趟是必须的：直接顺序改写会在中途撞上
 * (chapterId, order) 唯一索引。
 */
function resequenceChapterEvents(db: NovelDb, projectId: string, chapterId: string): void {
  const rows = db
    .select({ id: chapterEvents.id })
    .from(chapterEvents)
    .where(and(eq(chapterEvents.projectId, projectId), eq(chapterEvents.chapterId, chapterId)))
    .orderBy(asc(chapterEvents.order), asc(chapterEvents.id))
    .all();
  setTemporaryOrders(
    db,
    rows.map((row) => row.id),
  );
  setFinalOrders(
    db,
    rows.map((row) => row.id),
  );
}

/** 负序号占位（-1 起递减）：先把整章挪出非负区间，第二趟再写最终序号。 */
function setTemporaryOrders(db: NovelDb, ids: string[]): void {
  ids.forEach((id, index) => {
    db.update(chapterEvents)
      .set({ order: -(index + 1) })
      .where(eq(chapterEvents.id, id))
      .run();
  });
}

/** 按数组下标把给定 id 写成最终 `order`（0 起连续）。 */
function setFinalOrders(db: NovelDb, ids: string[]): void {
  ids.forEach((id, order) => {
    db.update(chapterEvents).set({ order }).where(eq(chapterEvents.id, id)).run();
  });
}

/**
 * 挑出可做事件抽取的章，按故事顺序返回。只收「写作成功且正文非空」的章：从没写完或正在写的章
 * 抽出来的结果是「没有可抽取的事件」，还会在时间线上多出一个注定失败的任务。`skipped` 带上被
 * 请求但没准备好的章，调用方可以直接告诉用户，而不是默默起一个白跑的任务。
 */
export function selectChaptersForExtractionInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
  chapterIds: string[],
): {
  eligible: { id: string; title: string; index: number }[];
  skipped: { id: string; title: string; writeState: string }[];
} {
  if (chapterIds.length === 0) return { eligible: [], skipped: [] };
  const rows = db
    .select({
      id: chapters.id,
      title: chapters.title,
      index: chapters.index,
      writeState: chapters.writeState,
      content: chapters.content,
    })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, chapterIds)))
    .orderBy(asc(chapters.index))
    .all();
  const eligible: { id: string; title: string; index: number }[] = [];
  const skipped: { id: string; title: string; writeState: string }[] = [];
  for (const row of rows) {
    if (row.writeState === "succeeded" && row.content.trim().length > 0) {
      eligible.push({ id: row.id, title: row.title, index: row.index });
    } else {
      skipped.push({ id: row.id, title: row.title, writeState: row.writeState });
    }
  }
  return { eligible, skipped };
}

/** 项目全部章的最小字段列表，按 (index, id) 排序；供下游导入与展示使用。 */
export function selectProjectChaptersInStoryOrder(
  db: MarkArtLandDb,
  projectId: string,
): { id: string; index: number; title: string }[] {
  return db
    .select({ id: chapters.id, index: chapters.index, title: chapters.title })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.index), asc(chapters.id))
    .all();
}

/**
 * 写章前置校验，不通过就抛错，错误消息本身即错误码。
 *
 * 给了 `instruction`（重写）只要求目标章写作成功；否则只能写「第一处未完成章」，且一次只能
 * 写一章——这是按顺序写作的强制点，跳章会被 `chapter_sequence_blocked` 拒绝。
 * 错误码：`invalid_input`（空列表）、`chapter_not_found`、`chapter_rework_requires_written_chapter`、
 * `no_writable_chapter`、`chapter_sequence_blocked`。
 */
export function assertChapterWritingAllowed(
  db: MarkArtLandDb,
  projectId: string,
  chapterIds: string[],
  instruction?: string,
): void {
  if (chapterIds.length === 0) throw new Error("invalid_input");
  const requested = db
    .select({
      id: chapters.id,
      index: chapters.index,
      writeState: chapters.writeState,
      content: chapters.content,
    })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.id, chapterIds)))
    .orderBy(asc(chapters.index))
    .all();
  // 请求里有不存在或不属于本项目的章：整批拒绝，不做部分放行。
  if (requested.length !== chapterIds.length) throw new Error("chapter_not_found");

  const isRework = !!instruction?.trim();
  if (isRework) {
    const invalid = requested.find((chapter) => chapter.writeState !== "succeeded");
    if (invalid) throw new Error("chapter_rework_requires_written_chapter");
    return;
  }

  // 顺序写的前提：只允许写第一个未完成章。读的是全项目最早的 idle/failed 章，与本次请求无关。
  const firstUnfinished = db
    .select({ id: chapters.id, index: chapters.index })
    .from(chapters)
    .where(and(eq(chapters.projectId, projectId), inArray(chapters.writeState, ["idle", "failed"])))
    .orderBy(asc(chapters.index))
    .get();
  if (!firstUnfinished) throw new Error("no_writable_chapter");
  // 单章且正好是第一处未完成章才放行；多章或不是它都按跳章处理。
  if (requested.length !== 1 || requested[0]?.id !== firstUnfinished.id) {
    throw new Error("chapter_sequence_blocked");
  }
}
