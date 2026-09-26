/**
 * 小说创作类任务的入队入口：故事圣经、章节大纲、章节正文三类后台任务在这里落到任务中心。
 *
 * 数据通道：页面 / agent 路由 → 本模块 → `TaskCenter.createOrReuseActive` → workers 里的
 * `runStoryBibleGeneration` / `runChapterOutlineGeneration` / `runChapterWriting`。
 * 边界：本模块只创建任务行与初始状态；生成、重试与状态推进由 worker 和任务中心负责。
 * 不变量：每个入队函数先过 `assertTaskEntrypoint(type, "page_route")`，再交给 `createOrReuseActive`
 * 判重（同项目 pending/running 中 type + model + relatedObject + payload 完全相同的任务会被复用）。
 */
import { type MarkArtLandDb, storyBible } from "@markartland/db";
import { newId, now } from "@markartland/shared";
import type { CreateTaskResult, TaskCenter, TaskRow } from "@markartland/tasks";
import { and, eq } from "drizzle-orm";
import { defaultModelRefForKind } from "./defaultModels";
import { assertTaskEntrypoint } from "./taskCreationPolicy";

interface StoryBibleNovel {
  id: string;
  title: string;
}

interface ChapterOutlineNovel {
  id: string;
  title: string;
  /** true = 在已有大纲后追加，false = 首次生成；两者 payload 不同，因此可各有一个活动任务。 */
  append: boolean;
  /** 本次要生成的章节数；缺省时 worker 依次回退到项目设置的章节数、12 章。 */
  count?: number;
}

interface ChapterWritingTarget {
  id: string;
  /** 所属小说 id；写进 payload 供调度序列键直接取值（缺省时序列键从章节表回查）。 */
  novelId?: string;
  title: string;
  /** 章节序号，从 0 起；展示与 payload 参数里按 1 起算（index + 1）。 */
  index: number;
  /** true = 写完自动链下一章。 */
  chain: boolean;
  /** 用户对本章的额外要求，原样传给 worker。 */
  instruction?: string;
}

/**
 * 入队故事圣经生成，只返回任务行。
 * 需要知道这次是新建还是复用（以及是否要改状态）时用 {@link enqueueStoryBibleGenerationResult}。
 */
export function enqueueStoryBibleGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: StoryBibleNovel,
): TaskRow {
  return enqueueStoryBibleGenerationResult(db, taskCenter, projectId, novel).task;
}

/**
 * 入队故事圣经生成，返回是否命中复用。
 * 只在真正新建任务（`reused === false`）时把故事圣经行置为 `queued`；复用不重写状态，
 * 避免把一个正在跑的任务的版本号再推高。
 */
export function enqueueStoryBibleGenerationResult(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: StoryBibleNovel,
): CreateTaskResult {
  assertTaskEntrypoint("story_bible_generation", "page_route");
  const result = taskCenter.createOrReuseActive({
    projectId,
    type: "story_bible_generation",
    relatedObject: { kind: "novel", id: novel.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Generate story bible: ${novel.title}`,
    payload: {
      desc: { key: "story_bible", params: { title: novel.title } },
    },
  });
  if (!result.reused) markStoryBibleQueued(db, projectId, novel.id);
  return result;
}

/** 入队章节大纲生成，只返回任务行；判断复用见 {@link enqueueChapterOutlineGenerationResult}。 */
export function enqueueChapterOutlineGeneration(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: ChapterOutlineNovel,
): TaskRow {
  return enqueueChapterOutlineGenerationResult(db, taskCenter, projectId, novel).task;
}

/**
 * 入队章节大纲生成，返回是否命中复用。
 * `maxRetries: 0`：失败不自动重排——重跑会重复追加章节，重试只走用户手动入口。
 */
export function enqueueChapterOutlineGenerationResult(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  novel: ChapterOutlineNovel,
): CreateTaskResult {
  assertTaskEntrypoint("chapter_outline_generation", "page_route");
  return taskCenter.createOrReuseActive({
    projectId,
    type: "chapter_outline_generation",
    relatedObject: { kind: "novel", id: novel.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `${novel.append ? "Extend" : "Generate"} chapter outline: ${novel.title}`,
    payload: {
      append: novel.append,
      count: novel.count,
      desc: {
        key: novel.append ? "chapter_outline_extend" : "chapter_outline",
        params: { title: novel.title },
      },
    },
    maxRetries: 0,
  });
}

/** 入队章节正文写作，只返回任务行；判断复用见 {@link enqueueChapterWritingResult}。 */
export function enqueueChapterWriting(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  chapter: ChapterWritingTarget,
): TaskRow {
  return enqueueChapterWritingResult(db, taskCenter, projectId, chapter).task;
}

/**
 * 入队章节正文写作，返回是否命中复用。
 * 序列键（见 `schedulerPolicy.ts` 的 `chapter_writing:<novelId>`）保证同一本小说同时只跑一章，
 * 因此链式写作（`chain`）不会并发写同一部书。这里不写 `maxRetries`，用任务中心默认值（2）；
 * 是否真的自动重排还要看抛出的错误自己有没有声明可重试（瞬时错误声明，鉴权/参数错误不声明）。
 */
export function enqueueChapterWritingResult(
  db: MarkArtLandDb,
  taskCenter: TaskCenter,
  projectId: string,
  chapter: ChapterWritingTarget,
): CreateTaskResult {
  assertTaskEntrypoint("chapter_writing", "page_route");
  return taskCenter.createOrReuseActive({
    projectId,
    type: "chapter_writing",
    relatedObject: { kind: "chapter", id: chapter.id },
    model: defaultModelRefForKind(db, projectId, "text"),
    description: `Write chapter ${chapter.index + 1}: ${chapter.title}`,
    payload: {
      desc: {
        key: "chapter_writing",
        params: { index: chapter.index + 1, title: chapter.title },
      },
      chain: chapter.chain,
      ...(chapter.novelId ? { novelId: chapter.novelId } : {}),
      ...(chapter.instruction ? { instruction: chapter.instruction } : {}),
    },
  });
}

/**
 * 把故事圣经行置为 `queued` 并递增 `version`；行不存在就新建（新行 version 从 0 起）。
 * 读改写在一个事务里完成，避免同一次点击触发两次入队时版本号互相覆盖。
 */
function markStoryBibleQueued(db: MarkArtLandDb, projectId: string, novelId: string): void {
  db.transaction((tx) => {
    const existing = tx.select().from(storyBible).where(eq(storyBible.projectId, projectId)).get();
    if (existing) {
      tx.update(storyBible)
        .set({ state: "queued", version: existing.version + 1, updatedAt: now() })
        .where(and(eq(storyBible.projectId, projectId), eq(storyBible.id, existing.id)))
        .run();
      return;
    }

    tx.insert(storyBible)
      .values({
        id: newId("bible"),
        projectId,
        novelId,
        structured: {},
        content: "",
        state: "queued",
        errorReason: null,
        version: 0,
        updatedAt: now(),
      })
      .run();
  });
}
