/** 小说导入、分章创作与改编流水线共享的数据契约。 */
import { z } from "zod";
import { GenerationState } from "./enums.js";

/** 未提供标题时持久化的哨兵值；客户端通过 i18n 展示本地化标题。 */
export const UNTITLED_NOVEL = "__untitled_novel__";

/** 标记小说设定已完成项目资料初始化；此后的空值属于用户保存值。 */
export const NOVEL_PROJECT_PREFILL_VERSION = 1;
/** 小说设定未提供时使用的每章目标字数。 */
export const DEFAULT_NOVEL_CHAPTER_TARGET_WORDS = 2000;
/** 小说设定未提供时使用的目标章节数；与项目总集数独立。 */
export const DEFAULT_NOVEL_TARGET_CHAPTERS = 12;

/** 小说项目及其导入来源、创作设定与生命周期状态。 */
export const NovelSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  author: z.string().default(""),
  sourcePath: z.string().nullable().default(null),
  mode: z.string().default("import"),
  idea: z.string().default(""),
  styleId: z.string().default(""),
  setup: z.record(z.unknown()).default({}),
  status: z.string().default("draft"),
  createdAt: z.number(),
});
/** 小说记录由导入来源、创作设定和生命周期状态共同描述。 */
export type Novel = z.infer<typeof NovelSchema>;

/** 小说生成设定；目标章节数与字数仅在用户配置时存在。 */
export const NovelSetupSchema = z
  .object({
    chapterTargetWords: z.number().int().positive().nullable().optional(),
    targetChapters: z.number().int().positive().nullable().optional(),
    tone: z.string().optional(),
    extra: z.string().optional(),
    projectPrefillVersion: z.literal(NOVEL_PROJECT_PREFILL_VERSION).optional(),
  })
  .default({});
/** 可选约束字数、章节数、语气及额外写作要求的生成设定。 */
export type NovelSetup = z.infer<typeof NovelSetupSchema>;

/** 章节正文及章节级写作、事件抽取状态；两个流程分别保留错误信息。 */
export const ChapterSchema = z.object({
  id: z.string(),
  novelId: z.string(),
  projectId: z.string(),
  index: z.number().int().nonnegative(),
  title: z.string(),
  content: z.string(),
  outline: z.string().default(""),
  summary: z.string().default(""),
  wordCount: z.number().int().nonnegative(),
  writeState: GenerationState.default("idle"),
  writeError: z.string().nullable().default(null),
  eventState: GenerationState.default("idle"),
  eventError: z.string().nullable().default(null),
});
/** 写作与事件抽取各自保留状态和错误，便于分别恢复失败流程。 */
export type Chapter = z.infer<typeof ChapterSchema>;

/** 故事圣经中的人物档案；四个字段都是生成后必须具备的内容。 */
export const StoryBibleCharacterSchema = z.object({
  name: z.string().min(1),
  role: z.string().min(1),
  bio: z.string().min(1),
  arc: z.string().min(1),
});

/** 适配流程使用的故事圣经；核心叙事字段必填，列表类附加信息可为空。 */
export const StoryBibleSchema = z.object({
  genre: z.string().min(1),
  premise: z.string().min(1),
  theme: z.string().min(1),
  world: z.string().min(1),
  lore: z.string().min(1),
  powerSystem: z.string().min(1),
  factions: z.array(z.string()).default([]),
  characters: z.array(StoryBibleCharacterSchema).min(1),
  conflict: z.string().min(1),
  mainPlot: z.string().min(1),
  characterArcs: z.array(z.string()).default([]),
  synopsis: z.string().min(1),
  styleNotes: z.string().min(1),
});
/** 适配时引用的核心事实集合，供后续骨架、大纲和剧本保持一致。 */
export type StoryBible = z.infer<typeof StoryBibleSchema>;

/** 单个章节大纲条目，标题与内容都必须非空。 */
export const ChapterOutlineItemSchema = z.object({
  title: z.string().min(1),
  outline: z.string().min(1),
});
/** 至少包含一章的大纲；空数组不能表示有效的章节规划。 */
export const ChapterOutlineSchema = z.array(ChapterOutlineItemSchema).min(1);
/** 每个条目将章节标题与本章规划内容绑定在一起。 */
export type ChapterOutlineItem = z.infer<typeof ChapterOutlineItemSchema>;

/** 一章完成后写回长期记忆的增量，空集合表示本章没有对应变化。 */
export const ChapterMemoryDeltaSchema = z.object({
  summary: z.string().default(""),
  characters: z.record(z.string()).default({}),
  openThreads: z.array(z.string()).default([]),
  resolvedThreads: z.array(z.string()).default([]),
  foreshadow: z.array(z.string()).default([]),
  paidOff: z.array(z.string()).default([]),
  timeline: z.array(z.string()).default([]),
  canon: z.array(z.string()).default([]),
});
/** 分别记录开放与已解决伏线、铺垫与回收、时间线和 canon 变化。 */
export type ChapterMemoryDeltaJson = z.infer<typeof ChapterMemoryDeltaSchema>;

/**
 * 从章节抽取的结构化事件是改编流程的输入单元；故事骨架、策略、分集大纲和剧本都以事件表为依据生成。
 */
export const ChapterEventSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  chapterId: z.string().optional(),
  order: z.number().int().nonnegative().optional(),
  chapterTitle: z.string().optional(),
  characters: z.array(z.string()).default([]),
  coreEvent: z.string().min(1),
  /** 0–10，表示事件与主线的关联强度。 */
  mainPlotRelevance: z.number().min(0).max(10),
  /** 0–10，表示事件包含的情节、人物与悬念信息密度。 */
  informationDensity: z.number().min(0).max(10),
  estimatedDurationSec: z.number().int().nonnegative(),
  /** 0–10，表示事件的情绪强度。 */
  emotionalIntensity: z.number().min(0).max(10),
  /** 0–10，供改编决策参考保留、合并或删去该事件。 */
  adaptationValue: z.number().min(0).max(10),
  notes: z.string().default(""),
  sourceStart: z.number().int().nonnegative().optional(),
  sourceEnd: z.number().int().nonnegative().optional(),
});
/** 保留事件评分与可选原文位置，供改编排序并回溯章节来源。 */
export type ChapterEvent = z.infer<typeof ChapterEventSchema>;
