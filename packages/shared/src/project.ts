import { z } from "zod";
import { Locale } from "./enums.js";

export const UserSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  /** scrypt hash, never the raw password */
  passwordHash: z.string(),
  locale: Locale.default("en"),
  createdAt: z.number(),
});
export type User = z.infer<typeof UserSchema>;

export const ProjectSchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string().min(1),
  intro: z.string().default(""),
  /** e.g. "comic_drama" — reserved for future project types */
  projectType: z.string().default("comic_drama"),
  artStyle: z.string().default(""),
  directorStyleId: z.string().nullable().default(null),
  genre: z.string().default(""),
  episodeCount: z.number().int().positive().default(60),
  episodeDurationSec: z.number().int().positive().default(90),
  videoRatio: z.string().default("9:16"),
  imageQuality: z.string().default("standard"),
  defaultTextModel: z.string().nullable().default(null),
  defaultImageModel: z.string().nullable().default(null),
  defaultVideoModel: z.string().nullable().default(null),
  defaultTtsModel: z.string().nullable().default(null),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ProjectCreateSchema = z.object({
  name: z.string().min(1),
  intro: z.string().default(""),
  projectType: z.string().default("comic_drama"),
  artStyle: z.string().default(""),
  directorStyleId: z.string().nullable().default(null),
  genre: z.string().default(""),
  episodeCount: z.number().int().positive().default(60),
  episodeDurationSec: z.number().int().positive().default(90),
  videoRatio: z.string().default("9:16"),
  imageQuality: z.string().default("standard"),
  defaultTextModel: z.string().nullable().default(null),
  defaultImageModel: z.string().nullable().default(null),
  defaultVideoModel: z.string().nullable().default(null),
  defaultTtsModel: z.string().nullable().default(null),
});
export type ProjectCreateInput = z.infer<typeof ProjectCreateSchema>;
