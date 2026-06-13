import { z } from "zod";
import { GenerationState, ProductionWorkspaceKind, ScriptWorkspaceKind } from "./enums.js";

/**
 * One of the two project-level script planning workspaces (skeleton /
 * strategy). `content` is the canonical markdown document the agent and user
 * co-edit; `structured` holds machine-readable extractions used downstream.
 */
export const ScriptWorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: ScriptWorkspaceKind,
  content: z.string().default(""),
  structured: z.record(z.unknown()).default({}),
  version: z.number().int().nonnegative().default(0),
  updatedAt: z.number(),
});
export type ScriptWorkspace = z.infer<typeof ScriptWorkspaceSchema>;

/**
 * One generated episode script (Project 1:N ScriptEpisode). Each
 * `<scriptItem name="…">…</scriptItem>` produced by the script-content skill
 * becomes (or updates) one durable row; `content` is the full episode
 * markdown. `extractState` tracks downstream asset extraction for this EP.
 */
export const ScriptEpisodeSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  /** display/order number — relations key on `id`, never on this */
  episode: z.number().int().positive().default(1),
  name: z.string().default(""),
  content: z.string().default(""),
  structured: z.record(z.unknown()).default({}),
  extractState: GenerationState.default("idle"),
  errorReason: z.string().nullable().default(null),
  version: z.number().int().nonnegative().default(0),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type ScriptEpisode = z.infer<typeof ScriptEpisodeSchema>;

/**
 * One production workspace document for one script episode
 * (unique per projectId + scriptEpisodeId + kind).
 */
export const EpisodeProductionWorkspaceSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  scriptEpisodeId: z.string(),
  kind: ProductionWorkspaceKind,
  content: z.string().default(""),
  structured: z.record(z.unknown()).default({}),
  version: z.number().int().nonnegative().default(0),
  updatedAt: z.number(),
});
export type EpisodeProductionWorkspace = z.infer<typeof EpisodeProductionWorkspaceSchema>;

/** ScriptEpisode N:N Asset usage join (replaces assets.relatedScriptIds JSON). */
export const ScriptEpisodeAssetSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  scriptEpisodeId: z.string(),
  assetId: z.string(),
  /** base asset or derived asset */
  assetKind: z.enum(["asset", "derived_asset"]).default("asset"),
  createdAt: z.number(),
});
export type ScriptEpisodeAsset = z.infer<typeof ScriptEpisodeAssetSchema>;

export const CharacterBioSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  gender: z.string().default(""),
  age: z.string().default(""),
  identity: z.string().default(""),
  personality: z.string().default(""),
  appearance: z.string().default(""),
  arc: z.string().default(""),
  speechStyle: z.string().default(""),
  bio: z.string().default(""),
});
export type CharacterBio = z.infer<typeof CharacterBioSchema>;

export const WorldbuildingSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  category: z.string().default("general"),
  content: z.string(),
  updatedAt: z.number(),
});
export type Worldbuilding = z.infer<typeof WorldbuildingSchema>;

export const EpisodeOutlineSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  episode: z.number().int().positive(),
  title: z.string().default(""),
  summary: z.string().default(""),
  hook: z.string().default(""),
  paywallPoint: z.boolean().default(false),
  coveredEventIds: z.array(z.string()).default([]),
  durationSec: z.number().int().nonnegative().default(0),
});
export type EpisodeOutline = z.infer<typeof EpisodeOutlineSchema>;
