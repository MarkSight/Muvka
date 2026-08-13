import { z } from "zod";
import { GenerationState } from "./enums.js";

/** Sentinel title stored when no title is provided; the client resolves it via i18n. */
export const UNTITLED_NOVEL = "__untitled_novel__";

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
export type Novel = z.infer<typeof NovelSchema>;

export const NovelSetupSchema = z
  .object({
    chapterTargetWords: z.number().int().positive().optional(),
    targetChapters: z.number().int().positive().optional(),
    tone: z.string().optional(),
    extra: z.string().optional(),
  })
  .default({});
export type NovelSetup = z.infer<typeof NovelSetupSchema>;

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
export type Chapter = z.infer<typeof ChapterSchema>;

export const StoryBibleCharacterSchema = z.object({
  name: z.string().min(1),
  role: z.string().min(1),
  bio: z.string().min(1),
  arc: z.string().min(1),
});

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
export type StoryBible = z.infer<typeof StoryBibleSchema>;

export const ChapterOutlineItemSchema = z.object({
  title: z.string().min(1),
  outline: z.string().min(1),
});
export const ChapterOutlineSchema = z.array(ChapterOutlineItemSchema).min(1);
export type ChapterOutlineItem = z.infer<typeof ChapterOutlineItemSchema>;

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
export type ChapterMemoryDeltaJson = z.infer<typeof ChapterMemoryDeltaSchema>;

/**
 * A structured event extracted from a chapter. This is the atomic unit the
 * whole adaptation pipeline is driven by — skeletons, strategies, episode
 * outlines, and script content are all generated from event tables.
 */
export const ChapterEventSchema = z.object({
  id: z.string().optional(),
  projectId: z.string().optional(),
  chapterId: z.string().optional(),
  order: z.number().int().nonnegative().optional(),
  chapterTitle: z.string().optional(),
  characters: z.array(z.string()).default([]),
  coreEvent: z.string().min(1),
  /** 0–10: how strongly this event ties into the main plot line */
  mainPlotRelevance: z.number().min(0).max(10),
  /** 0–10: density of plot/character/suspense information */
  informationDensity: z.number().min(0).max(10),
  estimatedDurationSec: z.number().int().nonnegative(),
  /** 0–10: emotional intensity */
  emotionalIntensity: z.number().min(0).max(10),
  /** 0–10: adaptation value — keep / merge / drop signal */
  adaptationValue: z.number().min(0).max(10),
  notes: z.string().default(""),
  sourceStart: z.number().int().nonnegative().optional(),
  sourceEnd: z.number().int().nonnegative().optional(),
});
export type ChapterEvent = z.infer<typeof ChapterEventSchema>;
