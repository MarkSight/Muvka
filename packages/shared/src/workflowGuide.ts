import { z } from "zod";

/** Version of the persisted workflow anchor payload. */
export const WORKFLOW_ANCHOR_VERSION = 1 as const;

/** Stable object ids used by workflow navigation and search. */
export const WORKFLOW_ANCHOR_OBJECT_KINDS = [
  "chapter",
  "script_episode",
  "storyboard",
  "video_track",
  "asset",
  "task",
] as const;

export const WorkflowAnchorObjectKindSchema = z.enum(WORKFLOW_ANCHOR_OBJECT_KINDS);
export type WorkflowAnchorObjectKind = z.infer<typeof WorkflowAnchorObjectKindSchema>;

/** Stable workflow stage ids are keys, not localized labels. */
export const WorkflowAnchorStageIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9][a-z0-9:_-]*$/);
export type WorkflowAnchorStageId = z.infer<typeof WorkflowAnchorStageIdSchema>;

const WorkflowObjectIdSchema = z.string().trim().min(1).max(200);
const WorkflowSubTabSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9][a-z0-9:_-]*$/)
  .transform((value) => value.slice(0, 64));

export const WorkflowAnchorSchema = z.object({
  version: z.literal(WORKFLOW_ANCHOR_VERSION).default(WORKFLOW_ANCHOR_VERSION),
  stageId: WorkflowAnchorStageIdSchema,
  episodeId: WorkflowObjectIdSchema.optional(),
  objectKind: WorkflowAnchorObjectKindSchema,
  objectId: WorkflowObjectIdSchema,
  subTab: WorkflowSubTabSchema.optional(),
  scrollTop: z
    .number()
    .finite()
    .transform((value) => Math.max(0, value))
    .default(0),
  updatedAt: z.number().int().nonnegative().default(0),
});
export type WorkflowAnchor = z.infer<typeof WorkflowAnchorSchema>;

export const WorkflowTrackModeSchema = z.enum(["full", "fast"]);
export type WorkflowTrackMode = z.infer<typeof WorkflowTrackModeSchema>;

export const WorkflowSessionSchema = z.object({
  anchor: WorkflowAnchorSchema.nullable().default(null),
  trackModeByEpisode: z.record(WorkflowTrackModeSchema).default({}),
});
export type WorkflowSession = z.infer<typeof WorkflowSessionSchema>;

/** The seven deterministic next-step categories owned by workflow guidance. */
export const WORKFLOW_TODO_KINDS = [
  "chapter_events_missing",
  "script_episode_storyboards_missing",
  "storyboard_image_missing",
  "storyboard_generation_failed",
  "video_track_candidate_missing",
  "video_track_generation_failed",
  "script_episodes_missing",
] as const;

export const WorkflowTodoKindSchema = z.enum(WORKFLOW_TODO_KINDS);
export type WorkflowTodoKind = z.infer<typeof WorkflowTodoKindSchema>;

export const WORKFLOW_TODO_SAMPLE_LIMIT = 20 as const;

export const WorkflowTodoSampleSchema = z.object({
  id: WorkflowObjectIdSchema,
  route: z.string().trim().min(1).max(500),
  /** Human-readable label (e.g. "EP3", "#2 Chapter title"); falls back to `id` when absent. */
  label: z.string().trim().min(1).max(200).optional(),
});
export type WorkflowTodoSample = z.infer<typeof WorkflowTodoSampleSchema>;

export const WorkflowTodoItemSchema = z.object({
  kind: WorkflowTodoKindSchema,
  count: z.number().int().nonnegative().default(0),
  sample: z.array(WorkflowTodoSampleSchema).max(WORKFLOW_TODO_SAMPLE_LIMIT).default([]),
  suppressedByTrackMode: z.boolean().default(false),
  suppressedCount: z.number().int().nonnegative().default(0),
  sourceGoal: z.string().trim().min(1).max(120).optional(),
});
export type WorkflowTodoItem = z.infer<typeof WorkflowTodoItemSchema>;

export const WorkflowTodoResultSchema = z.object({
  kinds: z.array(WorkflowTodoItemSchema).length(WORKFLOW_TODO_KINDS.length),
  /**
   * D-007 onboarding stage: an EMPTY project is "not_started" — the UI must
   * offer a create/import entry instead of a celebratory "all caught up".
   * "no_pending" means content exists with nothing actionable visible (some
   * work suppressed, e.g. fast-track); "completed" is a genuinely finished
   * pipeline. Defaults to "in_progress" for old persisted readers.
   */
  stage: z.enum(["not_started", "in_progress", "no_pending", "completed"]).default("in_progress"),
});
export type WorkflowTodoResult = z.infer<typeof WorkflowTodoResultSchema>;

export const WORKFLOW_SEARCH_GROUP_LIMIT = 20 as const;

export const WorkflowSearchItemSchema = z.object({
  id: WorkflowObjectIdSchema,
  route: z.string().trim().min(1).max(500),
  title: z.string().default(""),
  subtitle: z.string().default(""),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type WorkflowSearchItem = z.infer<typeof WorkflowSearchItemSchema>;

/** One entity-type group returned by the command-palette search. */
export const WorkflowSearchResultSchema = z.object({
  kind: WorkflowAnchorObjectKindSchema,
  items: z.array(WorkflowSearchItemSchema).max(WORKFLOW_SEARCH_GROUP_LIMIT).default([]),
  truncated: z.boolean().default(false),
});
export type WorkflowSearchResult = z.infer<typeof WorkflowSearchResultSchema>;

export const WorkflowSearchResultsSchema = z.array(WorkflowSearchResultSchema);
export type WorkflowSearchResults = z.infer<typeof WorkflowSearchResultsSchema>;

export const ConfirmationDescriptorSchema = z.object({
  titleKey: z.string().trim().min(1).max(160),
  messageKey: z.string().trim().min(1).max(160),
  messageParams: z.record(z.union([z.string(), z.number().finite()])).optional(),
  confirmLabelKey: z.string().trim().min(1).max(160).optional(),
  destructive: z.boolean().default(false),
});
export type ConfirmationDescriptor = z.infer<typeof ConfirmationDescriptorSchema>;
