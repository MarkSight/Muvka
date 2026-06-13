import { z } from "zod";
import { GenerationState } from "./enums.js";

export const NovelSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  author: z.string().default(""),
  sourcePath: z.string().nullable().default(null),
  createdAt: z.number(),
});
export type Novel = z.infer<typeof NovelSchema>;

export const ChapterSchema = z.object({
  id: z.string(),
  novelId: z.string(),
  projectId: z.string(),
  index: z.number().int().nonnegative(),
  title: z.string(),
  content: z.string(),
  wordCount: z.number().int().nonnegative(),
  eventState: GenerationState.default("idle"),
  eventError: z.string().nullable().default(null),
});
export type Chapter = z.infer<typeof ChapterSchema>;

/**
 * A structured event extracted from a chapter. This is the atomic unit the
 * whole adaptation pipeline is driven by — skeletons, strategies, episode
 * outlines, and script content are all generated from event tables.
 */
export const ChapterEventSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  chapterId: z.string(),
  order: z.number().int().nonnegative(),
  chapterTitle: z.string(),
  characters: z.array(z.string()).default([]),
  coreEvent: z.string(),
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
});
export type ChapterEvent = z.infer<typeof ChapterEventSchema>;
