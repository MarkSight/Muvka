import { z } from "zod";

/** A director style: rendering + camera + pacing rules applied across a project. */
export const DirectorStyleSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** null = built-in library entry, otherwise user/project owned */
  projectId: z.string().nullable().default(null),
  artStyle: z.string().default(""),
  cameraLanguage: z.string().default(""),
  colorRules: z.string().default(""),
  lineArt: z.string().default(""),
  storyboardDensity: z.string().default(""),
  lighting: z.string().default(""),
  pacing: z.string().default(""),
  performanceRules: z.string().default(""),
  /** extra prompt fragment appended to image/video prompts */
  promptFragment: z.string().default(""),
});
export type DirectorStyle = z.infer<typeof DirectorStyleSchema>;

/** Genre strategy: adaptation + pacing playbook for a story genre. */
export const GenreStrategySchema = z.object({
  id: z.string(),
  genre: z.string(),
  displayName: z.string(),
  adaptationStrategy: z.string().default(""),
  narrativePacing: z.string().default(""),
  hookPatterns: z.string().default(""),
  audienceNotes: z.string().default(""),
});
export type GenreStrategy = z.infer<typeof GenreStrategySchema>;

/**
 * Project-level creative memory. Injected as retrievable project state via a
 * tool at recall time — never written into the system prompt, so it cannot
 * break cache stability.
 */
export const CreativeMemorySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  kind: z.enum([
    "user_preference",
    "project_setting",
    "character_consistency",
    "style_lock",
    "model_habit",
    "revision_feedback",
  ]),
  title: z.string(),
  content: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type CreativeMemory = z.infer<typeof CreativeMemorySchema>;

/** Version snapshot for rollback of any versioned object. */
export const VersionSnapshotSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  objectKind: z.string(),
  objectId: z.string(),
  version: z.number().int().nonnegative(),
  snapshot: z.string(),
  note: z.string().default(""),
  createdAt: z.number(),
});
export type VersionSnapshot = z.infer<typeof VersionSnapshotSchema>;
