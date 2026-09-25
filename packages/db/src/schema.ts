import type {
  ContinuityEnforcement,
  ContinuityPolicy,
  CreativeObjectCapability,
  ScenarioCapabilityBinding,
  ScenarioObjectGraph,
  ScenarioParameter,
  ScenarioReviewGate,
  ScenarioStageGraph,
  StoryboardBlocking,
} from "@markartland/shared";
import { DEFAULT_RESOLUTION, DEFAULT_VIDEO_RATIO } from "@markartland/shared/projectOptions";
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// JSON columns are stored as text with drizzle's json mode; all
// project-scoped tables carry projectId for project isolation.

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").notNull().default("user"),
  locale: text("locale").notNull().default("en"),
  createdAt: integer("created_at").notNull(),
});

export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at").notNull().default(0),
    lastSeenAt: integer("last_seen_at").notNull(),
  },
  (t) => [
    index("auth_sessions_user_idx").on(t.userId),
    index("auth_sessions_expiry_idx").on(t.expiresAt),
  ],
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    name: text("name").notNull(),
    intro: text("intro").notNull().default(""),
    projectType: text("project_type").notNull().default("comic_drama"),
    promoPurpose: text("promo_purpose").notNull().default("ua_creative"),
    artStyle: text("art_style").notNull().default(""),
    directorStyleId: text("director_style_id"),
    genre: text("genre").notNull().default(""),
    episodeCount: integer("episode_count").notNull().default(60),
    episodeDurationSec: integer("episode_duration_sec").notNull().default(90),
    videoRatio: text("video_ratio").notNull().default(DEFAULT_VIDEO_RATIO),
    imageQuality: text("image_quality").notNull().default(DEFAULT_RESOLUTION),
    deletedAt: integer("deleted_at").notNull().default(0),
    purgeMediaKinds: text("purge_media_kinds", { mode: "json" })
      .$type<Array<"image" | "video" | "audio">>()
      .notNull()
      .default([]),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("projects_user_idx").on(t.userId)],
);

/**
 * The single ownership boundary for direct creation. A private scope belongs to
 * one user; a project scope mirrors one real project. The id is not an access
 * token — server commands still authorize the user/project on every operation.
 */
export const creationScopes = sqliteTable(
  "creation_scopes",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    check("creation_scopes_kind_check", sql`${t.kind} IN ('private','project')`),
    check(
      "creation_scopes_owner_check",
      sql`(${t.kind} = 'private' AND ${t.projectId} IS NULL) OR (${t.kind} = 'project' AND ${t.projectId} IS NOT NULL)`,
    ),
    uniqueIndex("creation_scopes_private_user_unique")
      .on(t.ownerUserId)
      .where(sql`${t.kind} = 'private'`),
    uniqueIndex("creation_scopes_project_unique").on(t.projectId).where(sql`${t.kind} = 'project'`),
    index("creation_scopes_owner_idx").on(t.ownerUserId, t.kind),
  ],
);

/** Creation history is intentionally separate from project Agent transcripts. */
export const creationThreads = sqliteTable(
  "creation_threads",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "cascade" }),
    title: text("title").notNull().default(""),
    titleSource: text("title_source").notNull().default("auto"),
    forkedFromThreadId: text("forked_from_thread_id").references(
      (): AnySQLiteColumn => creationThreads.id,
      { onDelete: "set null" },
    ),
    favorite: integer("favorite", { mode: "boolean" }).notNull().default(false),
    deletedAt: integer("deleted_at").notNull().default(0),
    lastSubmittedAt: integer("last_submitted_at").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    check("creation_threads_title_source_check", sql`${t.titleSource} IN ('auto','user')`),
    index("creation_threads_scope_activity_idx").on(t.scopeId, t.lastSubmittedAt, t.id),
    index("creation_threads_scope_deleted_idx").on(t.scopeId, t.deletedAt),
  ],
);

/** Immutable, user-owned metadata for one Data Root media payload. */
export const mediaAssetVersions = sqliteTable(
  "media_asset_versions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    dataRef: text("data_ref").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: integer("byte_length").notNull(),
    mediaKind: text("media_kind").notNull(),
    mediaType: text("media_type").notNull(),
    // Original upload file name (20260925 反馈: the @ reference menu shows the
    // image name + thumbnail). Null for generated outputs; dedupe keeps the
    // first upload's name.
    displayName: text("display_name"),
    width: integer("width"),
    height: integer("height"),
    durationMs: integer("duration_ms"),
    fps: real("fps"),
    audioCodec: text("audio_codec"),
    audioSampleRateHz: integer("audio_sample_rate_hz"),
    audioChannels: integer("audio_channels"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("media_asset_versions_owner_hash_unique").on(
      t.ownerUserId,
      t.sha256,
      t.byteLength,
      t.mediaType,
    ),
    index("media_asset_versions_owner_created_idx").on(t.ownerUserId, t.createdAt, t.id),
    index("media_asset_versions_data_ref_idx").on(t.dataRef),
    check("media_asset_versions_kind_check", sql`${t.mediaKind} IN ('image','video','audio')`),
    check("media_asset_versions_byte_length_check", sql`${t.byteLength} >= 0`),
    check(
      "media_asset_versions_dimensions_check",
      sql`(${t.width} IS NULL OR ${t.width} > 0) AND (${t.height} IS NULL OR ${t.height} > 0)`,
    ),
    check(
      "media_asset_versions_time_check",
      sql`(${t.durationMs} IS NULL OR ${t.durationMs} >= 0) AND (${t.fps} IS NULL OR ${t.fps} > 0)`,
    ),
    check(
      "media_asset_versions_audio_check",
      sql`(${t.audioSampleRateHz} IS NULL OR ${t.audioSampleRateHz} > 0) AND (${t.audioChannels} IS NULL OR ${t.audioChannels} > 0)`,
    ),
  ],
);

/** Visibility/organization is a relation; copying to a project never copies bytes. */
export const mediaAssetMemberships = sqliteTable(
  "media_asset_memberships",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "cascade" }),
    mediaVersionId: text("media_version_id")
      .notNull()
      .references(() => mediaAssetVersions.id, { onDelete: "restrict" }),
    sourceKind: text("source_kind").notNull(),
    sourceId: text("source_id").notNull(),
    state: text("state").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    removedAt: integer("removed_at"),
  },
  (t) => [
    uniqueIndex("media_asset_memberships_scope_version_unique").on(t.scopeId, t.mediaVersionId),
    index("media_asset_memberships_scope_state_idx").on(t.scopeId, t.state, t.createdAt, t.id),
    index("media_asset_memberships_version_idx").on(t.mediaVersionId, t.state),
    check("media_asset_memberships_state_check", sql`${t.state} IN ('active','removed')`),
    check(
      "media_asset_memberships_removed_check",
      sql`(${t.state} = 'active' AND ${t.removedAt} IS NULL) OR (${t.state} = 'removed' AND ${t.removedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * One immutable home-generation submission. Ownership truth is scopeId;
 * projectId is only a derived compatibility projection (D-022).
 */
export const generationRequests = sqliteTable(
  "generation_requests",
  {
    id: text("id").primaryKey(),
    scopeId: text("scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "cascade" }),
    threadId: text("thread_id")
      .notNull()
      .references(() => creationThreads.id, { onDelete: "cascade" }),
    clientRequestId: text("client_request_id").notNull(),
    modality: text("modality").notNull(),
    operation: text("operation").notNull().default("generate"),
    state: text("state").notNull().default("accepted"),
    promptText: text("prompt_text").notNull().default(""),
    promptNegative: text("prompt_negative"),
    /** Frozen, normalized GenerationRecipe at submission time. */
    recipe: text("recipe", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    recipeHash: text("recipe_hash").notNull(),
    /** Frozen capability registry snapshot + resolver trace (D-017/D-021). */
    capabilitySnapshot: text("capability_snapshot", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>(),
    resolverTrace: text("resolver_trace", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>(),
    parentRequestId: text("parent_request_id").references(
      (): AnySQLiteColumn => generationRequests.id,
      { onDelete: "set null" },
    ),
    sourceCandidateId: text("source_candidate_id"),
    /** TaskCenter task row executing this request (nullable until queued). */
    taskId: text("task_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("generation_requests_thread_client_unique").on(t.threadId, t.clientRequestId),
    index("generation_requests_scope_created_idx").on(t.scopeId, t.createdAt, t.id),
    index("generation_requests_thread_created_idx").on(t.threadId, t.createdAt, t.id),
    index("generation_requests_parent_idx").on(t.parentRequestId),
    check("generation_requests_modality_check", sql`${t.modality} IN ('image','video')`),
    check(
      "generation_requests_operation_check",
      sql`${t.operation} IN ('generate','variant','edit','extend','regenerate','remaster_2k','first_last_convert')`,
    ),
    check(
      "generation_requests_state_check",
      sql`${t.state} IN ('accepted','queued','running','partially_succeeded','succeeded','failed','cancelled')`,
    ),
  ],
);

/** Frozen input references: immutable media versions, never overwritable files. */
export const generationRequestInputs = sqliteTable(
  "generation_request_inputs",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => generationRequests.id, { onDelete: "cascade" }),
    mediaVersionId: text("media_version_id")
      .notNull()
      .references(() => mediaAssetVersions.id, { onDelete: "restrict" }),
    role: text("role").notNull(),
    ordinal: integer("ordinal").notNull(),
    label: text("label"),
    frozenHash: text("frozen_hash").notNull(),
    sourceScopeId: text("source_scope_id")
      .notNull()
      .references(() => creationScopes.id, { onDelete: "restrict" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("generation_request_inputs_role_ordinal_unique").on(t.requestId, t.role, t.ordinal),
    uniqueIndex("generation_request_inputs_version_role_unique").on(
      t.requestId,
      t.mediaVersionId,
      t.role,
    ),
    index("generation_request_inputs_version_idx").on(t.mediaVersionId),
    check("generation_request_inputs_ordinal_check", sql`${t.ordinal} >= 0`),
  ],
);

/** One provider dispatch or retry; retries append rows and never overwrite. */
export const generationAttempts = sqliteTable(
  "generation_attempts",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => generationRequests.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    state: text("state").notNull().default("created"),
    providerId: text("provider_id").notNull(),
    profileId: text("profile_id").notNull(),
    profileVersion: integer("profile_version").notNull(),
    /** Wire-safe request summary; never secrets, signed URLs or full prompts. */
    wireSummary: text("wire_summary", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    remoteJobId: text("remote_job_id"),
    billingReference: text("billing_reference"),
    /** Wire-safe error code/message; raw provider payloads stay out of the log. */
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: integer("created_at").notNull(),
    submittedAt: integer("submitted_at"),
    completedAt: integer("completed_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("generation_attempts_request_ordinal_unique").on(t.requestId, t.ordinal),
    // Composite target for generation_request_outputs so an output can never
    // attach to an attempt of another request.
    uniqueIndex("generation_attempts_id_request_unique").on(t.id, t.requestId),
    uniqueIndex("generation_attempts_remote_job_unique")
      .on(t.providerId, t.remoteJobId)
      .where(sql`${t.remoteJobId} IS NOT NULL`),
    uniqueIndex("generation_attempts_billing_unique")
      .on(t.billingReference)
      .where(sql`${t.billingReference} IS NOT NULL`),
    index("generation_attempts_request_state_idx").on(t.requestId, t.state),
    check(
      "generation_attempts_state_check",
      sql`${t.state} IN ('created','dispatching','accepted','acceptance_unknown','polling','succeeded','failed','cancelled')`,
    ),
    check(
      "generation_attempts_terminal_check",
      sql`(${t.state} NOT IN ('succeeded','failed','cancelled') OR ${t.completedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Candidate slot for one expected output of an attempt. Carries the
 * placeholder→materializing→ready/failed/quarantined/deleted state machine
 * (D-025); the immutable payload lives in media_asset_versions.
 */
export const generationRequestOutputs = sqliteTable(
  "generation_request_outputs",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    state: text("state").notNull().default("placeholder"),
    mediaVersionId: text("media_version_id").references(() => mediaAssetVersions.id, {
      onDelete: "restrict",
    }),
    mediaKind: text("media_kind").notNull(),
    hasNativeAudio: integer("has_native_audio", { mode: "boolean" }).notNull().default(false),
    lateResult: integer("late_result", { mode: "boolean" }).notNull().default(false),
    selected: integer("selected", { mode: "boolean" }).notNull().default(false),
    errorReason: text("error_reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    readyAt: integer("ready_at"),
  },
  (t) => [
    foreignKey({
      columns: [t.attemptId, t.requestId],
      foreignColumns: [generationAttempts.id, generationAttempts.requestId],
      name: "generation_request_outputs_attempt_fk",
    }),
    uniqueIndex("generation_request_outputs_attempt_ordinal_unique").on(t.attemptId, t.ordinal),
    index("generation_request_outputs_request_idx").on(t.requestId, t.state),
    index("generation_request_outputs_version_idx").on(t.mediaVersionId),
    check(
      "generation_request_outputs_state_check",
      sql`${t.state} IN ('placeholder','materializing','ready','failed','quarantined','deleted')`,
    ),
    check(
      "generation_request_outputs_ready_check",
      sql`(${t.state} NOT IN ('ready') OR ${t.mediaVersionId} IS NOT NULL)`,
    ),
    check(
      "generation_request_outputs_failure_check",
      sql`(${t.state} NOT IN ('failed','quarantined') OR ${t.errorReason} IS NOT NULL)`,
    ),
    check(
      "generation_request_outputs_kind_check",
      sql`${t.mediaKind} IN ('image','video','audio')`,
    ),
  ],
);

/** Append-only event stream; SSE is a projection, never the recovery truth. */
export const generationEvents = sqliteTable(
  "generation_events",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id")
      .notNull()
      .references(() => generationRequests.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: text("payload", { mode: "json" }).notNull().$type<Record<string, unknown>>(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("generation_events_request_seq_unique").on(t.requestId, t.seq),
    index("generation_events_request_created_idx").on(t.requestId, t.createdAt, t.seq),
  ],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/**
 * A user's own provider DECLARATION (not a credential). See
 * docs/designs/2026-09-21-api-connections-design.md D-006: the declaration and
 * the credential are deliberately two tables — `definition` holds a
 * `ProviderDef`-shaped JSON document with NO secret material, while the values
 * (API key, base URL) stay in `provider_configs` and its 0600 secret store.
 *
 * Lifecycle rules this table exists to support:
 *  - `id` is server-generated with a `personal_` prefix, so it can never
 *    shadow a built-in provider id;
 *  - `requestId` is the new-connection form's retry key, unique per user —
 *    resubmitting the same body returns the original row, a different body
 *    under the same key is a conflict;
 *  - `revision` is a positive counter used for optimistic-lock updates, so two
 *    open editors cannot silently overwrite each other.
 */
export const personalProviderDefinitions = sqliteTable(
  "personal_provider_definitions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    /** `ProviderDef` JSON — name, transport, endpoints, declared models. No secrets. */
    definition: text("definition", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** The four stable connection categories this definition claims, deduplicated. */
    capabilities: text("capabilities", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** Positive optimistic-lock counter; every accepted write increments it. */
    revision: integer("revision").notNull().default(1),
    requestId: text("request_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("personal_provider_defs_request_unique").on(t.userId, t.requestId),
    index("personal_provider_defs_user_idx").on(t.userId, t.createdAt),
  ],
);

export const novels = sqliteTable(
  "novels",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    title: text("title").notNull(),
    author: text("author").notNull().default(""),
    sourcePath: text("source_path"),
    /** "authored" (idea→bible→generate) | "import" (paste existing text). */
    mode: text("mode").notNull().default("import"),
    /** The user's seed idea for an authored novel. */
    idea: text("idea").notNull().default(""),
    /** Genre/style skill id (a `genre-*`/`style-*` pack) chosen at setup. */
    styleId: text("style_id").notNull().default(""),
    /** Authoring options: { chapterTargetWords, targetChapters, tone, extra }. */
    setup: text("setup", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    /** draft | bible | outlined | writing | done. */
    status: text("status").notNull().default("draft"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("novels_project_idx").on(t.projectId)],
);

/**
 * The Story Bible (project/novel 1:1) — the LLM-generated "settings" that seed
 * every authored chapter. `structured` is section-keyed (genre, premise, theme,
 * world, lore, powerSystem, factions[], characters[], conflict, mainPlot,
 * characterArcs[], synopsis, styleNotes). Its own generation state machine.
 */
export const storyBible = sqliteTable(
  "story_bible",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    novelId: text("novel_id")
      .notNull()
      .references(() => novels.id),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    content: text("content").notNull().default(""),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("story_bible_project_unique").on(t.projectId)],
);

/**
 * Running authoring memory (novel 1:1) — the managed context that keeps an
 * authored novel coherent across chapters without re-sending the whole book.
 * rollingSynopsis is compressed story-so-far; keyFacts is canon the model must
 * not contradict; tail is the verbatim end of the latest chapter for voice.
 */
export const novelMemory = sqliteTable(
  "novel_memory",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    novelId: text("novel_id")
      .notNull()
      .references(() => novels.id),
    rollingSynopsis: text("rolling_synopsis").notNull().default(""),
    keyFacts: text("key_facts", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    lastChapterIndex: integer("last_chapter_index").notNull().default(-1),
    tail: text("tail").notNull().default(""),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("novel_memory_novel_unique").on(t.novelId)],
);

export const chapters = sqliteTable(
  "chapters",
  {
    id: text("id").primaryKey(),
    novelId: text("novel_id")
      .notNull()
      .references(() => novels.id),
    projectId: text("project_id").notNull(),
    index: integer("idx").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    wordCount: integer("word_count").notNull().default(0),
    /** Per-chapter plan/beats — the generation target (authored novels). */
    outline: text("outline").notNull().default(""),
    /** One-paragraph recap produced after writing; feeds novel_memory. */
    summary: text("summary").notNull().default(""),
    /** Chapter-writing state machine (separate from eventState). */
    writeState: text("write_state").notNull().default("idle"),
    writeError: text("write_error"),
    eventState: text("event_state").notNull().default("idle"),
    eventError: text("event_error"),
  },
  (t) => [
    uniqueIndex("chapters_novel_order_unique").on(t.novelId, t.index),
    index("chapters_novel_idx").on(t.novelId),
    index("chapters_project_idx").on(t.projectId),
  ],
);

export const chapterEvents = sqliteTable(
  "chapter_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    chapterId: text("chapter_id")
      .notNull()
      .references(() => chapters.id),
    order: integer("ord").notNull(),
    chapterTitle: text("chapter_title").notNull(),
    characters: text("characters", { mode: "json" }).notNull().$type<string[]>().default([]),
    coreEvent: text("core_event").notNull(),
    mainPlotRelevance: real("main_plot_relevance").notNull().default(0),
    informationDensity: real("information_density").notNull().default(0),
    estimatedDurationSec: integer("estimated_duration_sec").notNull().default(0),
    emotionalIntensity: real("emotional_intensity").notNull().default(0),
    adaptationValue: real("adaptation_value").notNull().default(0),
    notes: text("notes").notNull().default(""),
    sourceStart: integer("source_start"),
    sourceEnd: integer("source_end"),
    sourceQuote: text("source_quote").notNull().default(""),
    confirmState: text("confirm_state").notNull().default("pending"),
    confirmedAt: integer("confirmed_at"),
  },
  (t) => [
    uniqueIndex("events_chapter_order_unique").on(t.chapterId, t.order),
    index("events_project_idx").on(t.projectId),
    index("events_chapter_idx").on(t.chapterId),
  ],
);

export const scriptWorkspaces = sqliteTable(
  "script_workspaces",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    // skeleton | strategy — project-level planning documents only.
    // ("script" rows are legacy; converted into script_episodes at startup.)
    kind: text("kind").notNull(),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("script_ws_unique").on(t.projectId, t.kind)],
);

/**
 * One generated episode script (Project 1:N ScriptEpisode). Every
 * <scriptItem name="…"> the script-content skill emits becomes one row.
 * All episode-scoped production state hangs off this table's id.
 */
export const scriptEpisodes = sqliteTable(
  "script_episodes",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** display/order number; relations key on id */
    episode: integer("episode").notNull().default(1),
    name: text("name").notNull().default(""),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** asset extraction lifecycle for this episode */
    extractState: text("extract_state").notNull().default("idle"),
    errorReason: text("error_reason"),
    /** Missing legacy values normalize to manual at the schema boundary. */
    continuityPolicy: text("continuity_policy")
      .notNull()
      .$type<ContinuityPolicy>()
      .default("manual"),
    continuityEnforcement: text("continuity_enforcement")
      .notNull()
      .$type<ContinuityEnforcement>()
      .default("off"),
    version: integer("version").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("script_episodes_project_idx").on(t.projectId),
    index("script_episodes_ep_idx").on(t.projectId, t.episode),
  ],
);

/**
 * One episode-level override per base character. The bound target is
 * polymorphic because it may point to either assets or derived_assets;
 * the continuity write owner validates project and target consistency.
 */
export const episodeCharacterBindings = sqliteTable(
  "episode_character_bindings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    characterAssetId: text("character_asset_id")
      .notNull()
      .references(() => assets.id),
    boundAssetKind: text("bound_asset_kind").notNull().default("asset"),
    boundAssetId: text("bound_asset_id").notNull(),
  },
  (t) => [
    uniqueIndex("ecb_episode_character_unique").on(t.scriptEpisodeId, t.characterAssetId),
    index("ecb_project_idx").on(t.projectId),
    index("ecb_character_idx").on(t.characterAssetId),
    index("ecb_bound_target_idx").on(t.boundAssetKind, t.boundAssetId),
    check("ecb_bound_asset_kind_check", sql`${t.boundAssetKind} IN ('asset','derived_asset')`),
  ],
);

/** Episode-scoped production workspaces (ScriptEpisode 1:N workspace kinds). */
export const episodeProductionWorkspaces = sqliteTable(
  "episode_production_workspaces",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    // shooting_plan | asset_list | storyboard_table | storyboard_panel | video_tracks
    kind: text("kind").notNull(),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("ep_prod_ws_unique").on(t.projectId, t.scriptEpisodeId, t.kind),
    index("ep_prod_ws_project_idx").on(t.projectId),
  ],
);

export const characterBios = sqliteTable(
  "character_bios",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull(),
    gender: text("gender").notNull().default(""),
    age: text("age").notNull().default(""),
    identity: text("identity").notNull().default(""),
    personality: text("personality").notNull().default(""),
    appearance: text("appearance").notNull().default(""),
    arc: text("arc").notNull().default(""),
    speechStyle: text("speech_style").notNull().default(""),
    bio: text("bio").notNull().default(""),
  },
  (t) => [index("bios_project_idx").on(t.projectId)],
);

export const worldbuilding = sqliteTable(
  "worldbuilding",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull().default("general"),
    content: text("content").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("world_project_idx").on(t.projectId)],
);

export const episodeOutlines = sqliteTable(
  "episode_outlines",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    episode: integer("episode").notNull(),
    title: text("title").notNull().default(""),
    summary: text("summary").notNull().default(""),
    hook: text("hook").notNull().default(""),
    paywallPoint: integer("paywall_point", { mode: "boolean" }).notNull().default(false),
    coveredEventIds: text("covered_event_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    durationSec: integer("duration_sec").notNull().default(0),
  },
  (t) => [index("outlines_project_idx").on(t.projectId)],
);

export const productionWorkspaces = sqliteTable(
  "production_workspaces",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    // shooting_plan | asset_list | storyboard_table | storyboard_panel | video_tracks
    kind: text("kind").notNull(),
    content: text("content").notNull().default(""),
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("prod_ws_unique").on(t.projectId, t.kind)],
);

export const assets = sqliteTable(
  "assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    type: text("type").notNull(), // character | scene | prop | clip | audio
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    prompt: text("prompt").notNull().default(""),
    /** unauthored | authored | failed — see promptGeneration.ts::authorObjectPrompt. */
    promptStatus: text("prompt_status").notNull().default("unauthored"),
    referenceImagePath: text("reference_image_path"),
    generatedImagePath: text("generated_image_path"),
    generationState: text("generation_state").notNull().default("idle"),
    errorReason: text("error_reason"),
    relatedScriptIds: text("related_script_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    relatedStoryboardIds: text("related_storyboard_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    voiceId: text("voice_id"),
    voiceBindState: text("voice_bind_state").notNull().default("idle"),
    filePath: text("file_path"),
    /** Open-ended structured asset metadata, including the promo feature card. */
    structured: text("structured", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    /** three_view sheets keep the source sheet; null preserves legacy single assets. */
    sheetKind: text("sheet_kind"),
    /** Cross-asset-type tag array (additive, defaults to empty). */
    tags: text("tags", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** When true, the asset is visible in every episode's "project library" group
     * unless explicitly linked (union semantic; does not change explicit mounts). */
    projectDefaultVisible: integer("project_default_visible", { mode: "boolean" })
      .notNull()
      .default(true),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("assets_project_idx").on(t.projectId), index("assets_type_idx").on(t.type)],
);

export const derivedAssets = sqliteTable(
  "derived_assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    baseAssetId: text("base_asset_id")
      .notNull()
      .references(() => assets.id),
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    prompt: text("prompt").notNull().default(""),
    /** unauthored | authored | failed — see promptGeneration.ts::authorObjectPrompt. */
    promptStatus: text("prompt_status").notNull().default("unauthored"),
    referenceImagePath: text("reference_image_path"),
    generatedImagePath: text("generated_image_path"),
    generationState: text("generation_state").notNull().default("idle"),
    errorReason: text("error_reason"),
    usageScenario: text("usage_scenario").notNull().default(""),
    /** Cross-asset-type tag array (additive, defaults to empty). */
    tags: text("tags", { mode: "json" }).notNull().$type<string[]>().default([]),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("derived_project_idx").on(t.projectId),
    index("derived_base_idx").on(t.baseAssetId),
  ],
);

/**
 * ScriptEpisode N:N Asset usage join (replaces assets.relatedScriptIds JSON).
 * assetId points at assets.id or derived_assets.id depending on assetKind,
 * so it carries no single foreign key.
 */
export const scriptEpisodeAssets = sqliteTable(
  "script_episode_assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    assetId: text("asset_id").notNull(),
    assetKind: text("asset_kind").notNull().default("asset"), // asset | derived_asset
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("sea_unique").on(t.scriptEpisodeId, t.assetId, t.assetKind),
    index("sea_project_idx").on(t.projectId),
    index("sea_asset_idx").on(t.assetId),
  ],
);

export const imageFlows = sqliteTable(
  "image_flows",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull().default(""),
    referenceImagePaths: text("reference_image_paths", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    prompt: text("prompt").notNull(),
    model: text("model").notNull(),
    aspectRatio: text("aspect_ratio").notNull().default(DEFAULT_VIDEO_RATIO),
    quality: text("quality").notNull().default(DEFAULT_RESOLUTION),
    styleNote: text("style_note").notNull().default(""),
    resultImagePath: text("result_image_path"),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    targetKind: text("target_kind"),
    targetId: text("target_id"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("flows_project_idx").on(t.projectId)],
);

export const audioBindings = sqliteTable(
  "audio_bindings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    characterAssetId: text("character_asset_id").notNull(),
    audioAssetId: text("audio_asset_id"),
    ttsModel: text("tts_model"),
    voiceId: text("voice_id"),
    matchedOn: text("matched_on", { mode: "json" })
      .notNull()
      .$type<Record<string, string>>()
      .default({}),
    state: text("state").notNull().default("idle"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("audio_bind_project_idx").on(t.projectId)],
);

export const storyboards = sqliteTable(
  "storyboards",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** durable owner: the script episode this row was generated from */
    scriptEpisodeId: text("script_episode_id"),
    /** display/order only — the relational key is scriptEpisodeId */
    episode: integer("episode").notNull().default(1),
    sceneNo: integer("scene_no").notNull().default(0),
    order: integer("ord").notNull(),
    durationSec: real("duration_sec").notNull().default(3),
    trackId: text("track_id"),
    visualPrompt: text("visual_prompt").notNull().default(""),
    /** unauthored | authored | failed — see promptGeneration.ts::authorObjectPrompt. */
    promptStatus: text("prompt_status").notNull().default("unauthored"),
    videoDesc: text("video_desc", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    relatedAssetIds: text("related_asset_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    imagePath: text("image_path"),
    needsImageGeneration: integer("needs_image_generation", { mode: "boolean" })
      .notNull()
      .default(true),
    generationState: text("generation_state").notNull().default("idle"),
    failureReason: text("failure_reason"),
    retries: text("retries", { mode: "json" })
      .notNull()
      .$type<{ at: number; reason: string }[]>()
      .default([]),
    subtitle: text("subtitle").notNull().default(""),
    /** generated dialogue audio for `subtitle` (TTS), and its own state machine */
    audioPath: text("audio_path"),
    audioState: text("audio_state").notNull().default("idle"),
    audioError: text("audio_error"),
    /** spatial blocking (A-1); `{}` = no blocking, see StoryboardBlockingSchema */
    blocking: text("blocking", { mode: "json" }).notNull().$type<StoryboardBlocking>().default({}),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("storyboards_project_idx").on(t.projectId),
    index("storyboards_episode_idx").on(t.projectId, t.episode),
    index("storyboards_script_ep_idx").on(t.scriptEpisodeId),
  ],
);

/**
 * Ordered StoryboardRow N:N Asset join (replaces relatedAssetIds JSON).
 * Storyboard image generation feeds linked asset images as reference images
 * in `order`. assetId points at assets.id or derived_assets.id by assetKind.
 */
export const storyboardAssets = sqliteTable(
  "storyboard_assets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    storyboardId: text("storyboard_id")
      .notNull()
      .references(() => storyboards.id),
    assetId: text("asset_id").notNull(),
    assetKind: text("asset_kind").notNull().default("asset"), // asset | derived_asset
    order: integer("ord").notNull().default(0),
  },
  (t) => [
    uniqueIndex("sba_unique").on(t.storyboardId, t.assetId, t.assetKind),
    index("sba_project_idx").on(t.projectId),
  ],
);

export const videoTracks = sqliteTable(
  "video_tracks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** durable owner: the script episode this track belongs to */
    scriptEpisodeId: text("script_episode_id"),
    order: integer("ord").notNull(),
    /** legacy single-storyboard link; new code uses video_track_storyboards */
    storyboardId: text("storyboard_id"),
    prompt: text("prompt").notNull().default(""),
    referenceAssetIds: text("reference_asset_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    storyboardImagePath: text("storyboard_image_path"),
    lastFrameImagePath: text("last_frame_image_path"),
    durationSec: real("duration_sec").notNull().default(5),
    model: text("model"),
    selectedCandidateId: text("selected_candidate_id"),
    /** Remote job id saved immediately on submit, used for polling. */
    remoteJobId: text("remote_job_id"),
    /** Frozen GenerationSnapshot JSON captured at submission time. */
    generationSnapshotRef: text("generation_snapshot_ref"),
    /** null falls back to the project-level videoRatio/imageQuality. */
    aspectRatio: text("aspect_ratio"),
    resolution: text("resolution"),
    state: text("state").notNull().default("idle"),
    failureReason: text("failure_reason"),
    audioAssetIds: text("audio_asset_ids", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("tracks_project_idx").on(t.projectId),
    index("tracks_script_ep_idx").on(t.scriptEpisodeId),
  ],
);

/** Immutable-at-start parameters and mutable lifecycle state for a promo loop. */
export const promoBatchRuns = sqliteTable(
  "promo_batch_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull().default(""),
    params: text("params", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    state: text("state").notNull().default("pending"),
    stopRequested: integer("stop_requested", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("promo_batch_runs_project_idx").on(t.projectId)],
);

/**
 * Ordered VideoTrack 1:N StoryboardRow membership — one video generation unit
 * may aggregate several storyboard rows that share a track group.
 */
export const videoTrackStoryboards = sqliteTable(
  "video_track_storyboards",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    videoTrackId: text("video_track_id")
      .notNull()
      .references(() => videoTracks.id),
    storyboardId: text("storyboard_id")
      .notNull()
      .references(() => storyboards.id),
    order: integer("ord").notNull().default(0),
  },
  (t) => [
    uniqueIndex("vts_unique").on(t.videoTrackId, t.storyboardId),
    index("vts_project_idx").on(t.projectId),
    index("vts_storyboard_idx").on(t.storyboardId),
  ],
);

/**
 * Ordered VideoTrack N:N media references (replaces referenceAssetIds /
 * audioAssetIds JSON). sourceKind: asset | derived_asset | storyboard_image |
 * audio; role: first_frame | last_frame | reference_image | voice | bgm | …
 */
export const videoTrackReferences = sqliteTable(
  "video_track_references",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    videoTrackId: text("video_track_id")
      .notNull()
      .references(() => videoTracks.id),
    sourceKind: text("source_kind").notNull(),
    sourceId: text("source_id").notNull(),
    role: text("role").notNull().default("reference_image"),
    order: integer("ord").notNull().default(0),
    holdSec: real("hold_sec"),
    segmentNote: text("segment_note"),
  },
  (t) => [
    uniqueIndex("vtr_unique").on(t.videoTrackId, t.sourceKind, t.sourceId, t.role),
    index("vtr_project_idx").on(t.projectId),
  ],
);

export const videoCandidates = sqliteTable(
  "video_candidates",
  {
    id: text("id").primaryKey(),
    trackId: text("track_id")
      .notNull()
      .references(() => videoTracks.id),
    projectId: text("project_id").notNull(),
    filePath: text("file_path"),
    taskId: text("task_id"),
    remoteProviderId: text("remote_provider_id"),
    remoteModel: text("remote_model"),
    remoteJobId: text("remote_job_id"),
    remoteState: text("remote_state"),
    recoveryState: text("recovery_state").notNull().default("none"),
    remoteSubmittedAt: integer("remote_submitted_at"),
    lastPolledAt: integer("last_polled_at"),
    recoverAfter: integer("recover_after"),
    inputFingerprint: text("input_fingerprint"),
    /** Frozen GenerationSnapshot JSON captured at submission time. Recovery
     * reads this ref instead of re-reading current track parameters. */
    generationSnapshotRef: text("generation_snapshot_ref"),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    durationSec: real("duration_sec").notNull().default(0),
    origin: text("origin").notNull().default("generated"),
    sourceCandidateId: text("source_candidate_id"),
    sourceTrackId: text("source_track_id"),
    /** Idempotent billing reference the dispatch reserved under (credit_ledger). */
    billingReference: text("billing_reference"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("candidates_track_idx").on(t.trackId),
    index("candidates_state_recover_idx").on(t.state, t.recoverAfter),
  ],
);

/**
 * Media candidates store the results of generation operations, including
 * native audio+video output from models like H3 and Seedance 2.5.
 * For video candidates with hasNativeAudio=true, the filePath points to a
 * video file whose audio track carries the generated native audio — no
 * separate audio file or TTS step is needed.
 */
export const mediaCandidates = sqliteTable(
  "media_candidates",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /**
     * Compatibility projection of the owning creation scope (D-022): new
     * writes derive it from the scope; the query truth for creation-home is
     * scopeId. Nullable plain text (no FK) like the legacy projectId column —
     * projection integrity is reconciled by the scope audit, not by cascades
     * that would block project purges.
     */
    scopeId: text("scope_id"),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    mediaKind: text("media_kind").notNull(),
    filePath: text("file_path"),
    state: text("state").notNull().default("idle"),
    errorReason: text("error_reason"),
    selected: integer("selected", { mode: "boolean" }).notNull().default(false),
    prompt: text("prompt"),
    model: text("model"),
    /** Frozen GenerationSnapshot JSON captured from the exact image request. */
    generationSnapshotRef: text("generation_snapshot_ref"),
    /** Stable fingerprint of prompt/model/reference content used for staleness checks. */
    inputFingerprint: text("input_fingerprint"),
    /** True when this video candidate contains native audio in its stream.
     * Native audio comes from combined audio+video models (H3 FL2VA/Ref2VA,
     * Seedance 2.5) and does NOT require a separate TTS or audio generation step.
     * False or NULL for legacy video candidates that need separate audio tracks. */
    hasNativeAudio: integer("has_native_audio", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    selectedAt: integer("selected_at"),
  },
  (t) => [
    index("media_candidates_target_idx").on(t.projectId, t.targetKind, t.targetId, t.mediaKind),
    index("media_candidates_selected_idx").on(t.projectId, t.selected),
    index("media_candidates_native_audio_idx").on(t.projectId, t.hasNativeAudio),
    index("media_candidates_scope_idx").on(t.scopeId, t.createdAt),
  ],
);

/**
 * One immutable delivery-quality evaluation attempt. The candidate reference is
 * polymorphic because gates protect clip composites, delivery assets, and
 * delivery variants through the same owner.
 */
export const deliveryGateRuns = sqliteTable(
  "delivery_gate_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    candidateKind: text("candidate_kind").notNull(),
    candidateId: text("candidate_id").notNull(),
    policyVersion: text("policy_version").notNull(),
    sourceFingerprint: text("source_fingerprint").notNull(),
    status: text("status").notNull().default("pending"),
    manualDecision: text("manual_decision", { mode: "json" }).$type<Record<
      string,
      unknown
    > | null>(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    completedAt: integer("completed_at"),
  },
  (t) => [
    uniqueIndex("delivery_gate_runs_fingerprint_unique").on(
      t.projectId,
      t.candidateKind,
      t.candidateId,
      t.policyVersion,
      t.sourceFingerprint,
    ),
    index("delivery_gate_runs_candidate_idx").on(
      t.projectId,
      t.candidateKind,
      t.candidateId,
      t.createdAt,
    ),
    index("delivery_gate_runs_status_idx").on(t.projectId, t.status, t.updatedAt),
  ],
);

/** Named completeness/spec/visual/manual evidence produced by a gate run. */
export const deliveryGateResults = sqliteTable(
  "delivery_gate_results",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    gateRunId: text("gate_run_id")
      .notNull()
      .references(() => deliveryGateRuns.id, { onDelete: "cascade" }),
    checkSource: text("check_source").notNull(),
    checkId: text("check_id").notNull(),
    status: text("status").notNull(),
    ruleSource: text("rule_source").notNull().default(""),
    expected: text("expected", { mode: "json" }).$type<unknown>(),
    actual: text("actual", { mode: "json" }).$type<unknown>(),
    detail: text("detail").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("delivery_gate_results_check_unique").on(t.gateRunId, t.checkSource, t.checkId),
    index("delivery_gate_results_run_idx").on(t.gateRunId, t.createdAt),
    index("delivery_gate_results_project_status_idx").on(t.projectId, t.status),
  ],
);

/**
 * Immutable-at-start episode delivery snapshot. Lifecycle fields may change,
 * while the ordered member rows below remain the captured source of truth.
 */
export const deliveryTimelines = sqliteTable(
  "delivery_timelines",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    timelineKey: text("timeline_key").notNull(),
    sourceFingerprint: text("source_fingerprint").notNull(),
    aspectRatio: text("aspect_ratio").notNull(),
    locale: text("locale").notNull(),
    status: text("status").notNull().default("preview"),
    taskId: text("task_id"),
    outputCandidateId: text("output_candidate_id"),
    errorCode: text("error_code"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    startedAt: integer("started_at"),
    completedAt: integer("completed_at"),
  },
  (t) => [
    uniqueIndex("delivery_timelines_key_unique").on(t.projectId, t.timelineKey),
    index("delivery_timelines_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    index("delivery_timelines_source_idx").on(t.projectId, t.sourceFingerprint),
  ],
);

/** Ordered clip membership and all inputs frozen into a delivery timeline. */
export const deliveryTimelineItems = sqliteTable(
  "delivery_timeline_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    timelineId: text("timeline_id")
      .notNull()
      .references(() => deliveryTimelines.id, { onDelete: "cascade" }),
    scriptEpisodeId: text("script_episode_id")
      .notNull()
      .references(() => scriptEpisodes.id, { onDelete: "restrict" }),
    videoTrackId: text("video_track_id")
      .notNull()
      .references(() => videoTracks.id, { onDelete: "restrict" }),
    selectedCompositeId: text("selected_composite_id")
      .notNull()
      .references(() => mediaCandidates.id, { onDelete: "restrict" }),
    order: integer("ord").notNull(),
    episodeOrder: integer("episode_ord").notNull(),
    clipOrder: integer("clip_ord").notNull(),
    inMs: integer("in_ms").notNull(),
    outMs: integer("out_ms").notNull(),
    transition: text("transition", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    audio: text("audio", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    subtitle: text("subtitle", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    overlay: text("overlay", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    gateRunIds: text("gate_run_ids", { mode: "json" }).notNull().$type<string[]>().default([]),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("delivery_timeline_items_order_unique").on(t.timelineId, t.order),
    uniqueIndex("delivery_timeline_items_track_unique").on(t.timelineId, t.videoTrackId),
    index("delivery_timeline_items_project_idx").on(t.projectId, t.timelineId),
    index("delivery_timeline_items_episode_idx").on(t.timelineId, t.episodeOrder, t.clipOrder),
  ],
);

/** One-axis experiment group; aspect and locale remain delivery dimensions. */
export const deliveryVariantGroups = sqliteTable(
  "delivery_variant_groups",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    groupKey: text("group_key").notNull(),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    axis: text("axis").notNull(),
    baselineMemberId: text("baseline_member_id"),
    winnerMemberId: text("winner_member_id"),
    winnerReviewer: text("winner_reviewer"),
    winnerReason: text("winner_reason"),
    winnerAt: integer("winner_at"),
    status: text("status").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("delivery_variant_groups_key_unique").on(t.projectId, t.groupKey),
    index("delivery_variant_groups_target_idx").on(
      t.projectId,
      t.targetKind,
      t.targetId,
      t.updatedAt,
    ),
  ],
);

/** Durable member lineage; regeneration supersedes one member, never the group baseline. */
export const deliveryVariantMembers = sqliteTable(
  "delivery_variant_members",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    groupId: text("group_id")
      .notNull()
      .references(() => deliveryVariantGroups.id, { onDelete: "cascade" }),
    candidateKind: text("candidate_kind").notNull(),
    candidateId: text("candidate_id").notNull(),
    axisValue: text("axis_value").notNull(),
    aspectRatio: text("aspect_ratio").notNull(),
    locale: text("locale").notNull(),
    baselineMemberId: text("baseline_member_id"),
    sourceMemberId: text("source_member_id"),
    supersedesMemberId: text("supersedes_member_id"),
    batchId: text("batch_id"),
    clipId: text("clip_id"),
    taskId: text("task_id"),
    gateRunId: text("gate_run_id").references(() => deliveryGateRuns.id, {
      onDelete: "set null",
    }),
    tags: text("tags", { mode: "json" }).notNull().$type<Record<string, unknown>>().default({}),
    outcome: text("outcome", { mode: "json" }).$type<Record<string, unknown> | null>(),
    status: text("status").notNull().default("active"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("delivery_variant_members_candidate_unique").on(
      t.groupId,
      t.candidateKind,
      t.candidateId,
    ),
    index("delivery_variant_members_group_idx").on(t.groupId, t.status, t.createdAt),
    index("delivery_variant_members_clip_idx").on(t.projectId, t.batchId, t.clipId),
    index("delivery_variant_members_lineage_idx").on(t.groupId, t.supersedesMemberId),
  ],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /**
     * Compatibility projection of the owning creation scope (D-022): new
     * writes derive it from the scope; the query truth for creation-home is
     * scopeId. Nullable plain text (no FK) like the legacy projectId column —
     * projection integrity is reconciled by the scope audit, not by cascades
     * that would block project purges.
     */
    scopeId: text("scope_id"),
    type: text("type").notNull(),
    relatedObject: text("related_object", { mode: "json" }).$type<{
      kind: string;
      id: string;
    } | null>(),
    model: text("model"),
    description: text("description").notNull().default(""),
    state: text("state").notNull().default("pending"),
    startTime: integer("start_time"),
    endTime: integer("end_time"),
    workerOwner: text("worker_owner"),
    workerHeartbeatAt: integer("worker_heartbeat_at"),
    failureReason: text("failure_reason"),
    retryCount: integer("retry_count").notNull().default(0),
    maxRetries: integer("max_retries").notNull().default(2),
    payload: text("payload", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("tasks_project_idx").on(t.projectId),
    index("tasks_scope_idx").on(t.scopeId, t.state, t.createdAt),
    index("tasks_state_idx").on(t.state),
    index("tasks_state_created_idx").on(t.state, t.createdAt),
  ],
);

export const providerConfigs = sqliteTable(
  "provider_configs",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id").notNull(),
    /**
     * NULL = system tier (admin-managed, shared fallback). Non-null = that
     * user's personal override, invisible to every other user including
     * admin — mirrors the `requireProject` isolation precedent with no
     * bypass. See docs/designs/2026-08-20-用户绑定LLM连接隔离.md.
     */
    userId: text("user_id").references(() => users.id),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    inputValues: text("input_values", { mode: "json" })
      .notNull()
      .$type<Record<string, string>>()
      .default({}),
    enabledModels: text("enabled_models", { mode: "json" }).notNull().$type<string[]>().default([]),
    /** scheduler pool overrides; null → fall back to the provider def defaults */
    concurrency: integer("concurrency"),
    rateLimitPerMin: integer("rate_limit_per_min"),
    lastTestAt: integer("last_test_at"),
    lastTestOk: integer("last_test_ok", { mode: "boolean" }),
  },
  (t) => [
    uniqueIndex("provider_configs_user_unique")
      .on(t.providerId, t.userId)
      .where(sql`${t.userId} is not null`),
    uniqueIndex("provider_configs_system_unique").on(t.providerId).where(sql`${t.userId} is null`),
    index("provider_configs_user_idx").on(t.userId),
  ],
);

export const providerFileReferences = sqliteTable(
  "provider_file_references",
  {
    id: text("id").primaryKey(),
    localRef: text("local_ref").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: integer("byte_length").notNull(),
    mediaType: text("media_type").notNull(),
    filename: text("filename"),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
    purpose: text("purpose").notNull().default("inference"),
    sourceKind: text("source_kind").notNull().default("unknown"),
    sourceId: text("source_id").notNull().default(""),
    /**
     * Which provider_configs row's credentials created this reference; a
     * file uploaded under one user's key is not valid under another's or
     * the system's. NULL on rows migrated from before per-user connections
     * existed — treated as "owner unknown", never reused across owners.
     */
    configId: text("config_id").references(() => providerConfigs.id),
    providerReference: text("provider_reference", { mode: "json" }).$type<Record<
      string,
      string
    > | null>(),
    state: text("state").notNull().default("uploading"),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastVerifiedAt: integer("last_verified_at"),
    expiresAt: integer("expires_at"),
  },
  (t) => [
    uniqueIndex("provider_file_refs_key_unique").on(
      t.sha256,
      t.byteLength,
      t.mediaType,
      t.providerId,
      t.modelName,
      t.purpose,
      t.sourceKind,
      t.sourceId,
      t.configId,
    ),
    index("provider_file_refs_state_idx").on(t.state),
    index("provider_file_refs_local_idx").on(t.localRef),
  ],
);

export const providerSkillReferences = sqliteTable(
  "provider_skill_references",
  {
    id: text("id").primaryKey(),
    skillName: text("skill_name").notNull(),
    skillMd5: text("skill_md5").notNull(),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
    /** Same owner-scoping rationale as providerFileReferences.configId. */
    configId: text("config_id").references(() => providerConfigs.id),
    providerReference: text("provider_reference", { mode: "json" }).$type<Record<
      string,
      string
    > | null>(),
    state: text("state").notNull().default("uploading"),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastVerifiedAt: integer("last_verified_at"),
    expiresAt: integer("expires_at"),
  },
  (t) => [
    uniqueIndex("provider_skill_refs_key_unique").on(
      t.skillName,
      t.skillMd5,
      t.providerId,
      t.modelName,
      t.configId,
    ),
    index("provider_skill_refs_state_idx").on(t.state),
    index("provider_skill_refs_skill_idx").on(t.skillName),
  ],
);

export const modelBindings = sqliteTable(
  "model_bindings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id"),
    kind: text("kind").notNull(), // text | image | video | tts
    slot: text("slot").notNull(),
    providerId: text("provider_id").notNull(),
    modelName: text("model_name").notNull(),
  },
  (t) => [uniqueIndex("bindings_unique").on(t.projectId, t.kind, t.slot)],
);

export const directorStyles = sqliteTable("director_styles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  projectId: text("project_id"),
  artStyle: text("art_style").notNull().default(""),
  cameraLanguage: text("camera_language").notNull().default(""),
  colorRules: text("color_rules").notNull().default(""),
  lineArt: text("line_art").notNull().default(""),
  storyboardDensity: text("storyboard_density").notNull().default(""),
  lighting: text("lighting").notNull().default(""),
  pacing: text("pacing").notNull().default(""),
  performanceRules: text("performance_rules").notNull().default(""),
  promptFragment: text("prompt_fragment").notNull().default(""),
});

export const genreStrategies = sqliteTable("genre_strategies", {
  id: text("id").primaryKey(),
  genre: text("genre").notNull().unique(),
  displayName: text("display_name").notNull(),
  adaptationStrategy: text("adaptation_strategy").notNull().default(""),
  narrativePacing: text("narrative_pacing").notNull().default(""),
  hookPatterns: text("hook_patterns").notNull().default(""),
  audienceNotes: text("audience_notes").notNull().default(""),
});

export const creativeMemory = sqliteTable(
  "creative_memory",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    /** Stable user-facing key used to surface, rather than overwrite, decision conflicts. */
    decisionKey: text("decision_key"),
    /** Provenance is populated only for human-confirmed decision memories. */
    sourceSessionId: text("source_session_id"),
    sourceTurnId: text("source_turn_id"),
    candidateFingerprint: text("candidate_fingerprint"),
    confirmedAt: integer("confirmed_at"),
    confirmedBy: text("confirmed_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("memory_project_idx").on(t.projectId),
    index("memory_decision_key_idx").on(t.projectId, t.kind, t.decisionKey),
    index("memory_candidate_fingerprint_idx").on(t.projectId, t.candidateFingerprint),
  ],
);

export const versionSnapshots = sqliteTable(
  "version_snapshots",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    objectKind: text("object_kind").notNull(),
    objectId: text("object_id").notNull(),
    version: integer("version").notNull(),
    snapshot: text("snapshot").notNull(),
    note: text("note").notNull().default(""),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("versions_object_idx").on(t.projectId, t.objectKind, t.objectId)],
);

/**
 * Monotonic compare-and-swap head for an episode production aggregate.
 * Historical payloads stay in versionSnapshots; this table only owns the
 * current revision number used to reject stale writes.
 */
export const episodeRevisionHeads = sqliteTable(
  "episode_revision_heads",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    episodeId: text("episode_id")
      .notNull()
      .references(() => scriptEpisodes.id),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("episode_revision_heads_episode_unique").on(t.projectId, t.episodeId),
    index("episode_revision_heads_project_idx").on(t.projectId),
  ],
);

/**
 * One row per asynchronous review comment. Targets are polymorphic and are
 * validated by the review-annotation command owner before insertion.
 */
export const reviewAnnotations = sqliteTable(
  "review_annotations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    targetKind: text("target_kind").notNull(),
    targetId: text("target_id").notNull(),
    body: text("body").notNull(),
    status: text("status").notNull().default("open"),
    actor: text("actor").notNull(),
    source: text("source").notNull(),
    snapshotVersion: integer("snapshot_version"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("review_annotations_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    index("review_annotations_target_idx").on(t.projectId, t.targetKind, t.targetId),
  ],
);

export const agentSessions = sqliteTable(
  "agent_sessions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** the frozen system prompt for this session — never mutated after creation */
    systemPrompt: text("system_prompt").notNull(),
    messages: text("messages", { mode: "json" }).notNull().$type<unknown[]>().default([]),
    transcript: text("transcript", { mode: "json" }).notNull().$type<unknown>().default({
      version: 1,
      messages: [],
      pendingUserQuestion: null,
      turn: null,
      revision: 0,
    }),
    /** archived compression chunks: { path, topics, createdAt }[] */
    chunks: text("chunks", { mode: "json" })
      .notNull()
      .$type<{ path: string; topics: string; createdAt: number }[]>()
      .default([]),
    model: text("model").notNull(),
    title: text("title").notNull().default(""),
    deletedAt: integer("deleted_at").notNull().default(0),
    lastMessageAt: integer("last_message_at").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("sessions_project_idx").on(t.projectId)],
);

/**
 * A provisional decision extracted only after a turn has completed and been
 * persisted. Confirmation remains a separate, human-owned command that writes
 * a `creative_memory(kind=decision)` row with the provenance columns above.
 */
export const agentDecisionCandidates = sqliteTable(
  "agent_decision_candidates",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    turnId: text("turn_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    decisionKey: text("decision_key").notNull(),
    title: text("title").notNull().default(""),
    content: text("content").notNull(),
    status: text("status").notNull().default("provisional"),
    confirmedMemoryId: text("confirmed_memory_id").references(() => creativeMemory.id, {
      onDelete: "set null",
    }),
    confirmedAt: integer("confirmed_at"),
    confirmedBy: text("confirmed_by"),
    rejectedAt: integer("rejected_at"),
    rejectedBy: text("rejected_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("agent_decision_candidate_idempotency_unique").on(
      t.projectId,
      t.sessionId,
      t.turnId,
      t.fingerprint,
    ),
    index("agent_decision_candidates_project_status_idx").on(t.projectId, t.status, t.updatedAt),
    index("agent_decision_candidates_session_idx").on(t.sessionId, t.createdAt),
    check(
      "agent_decision_candidates_status_check",
      sql`${t.status} IN ('provisional','confirmed','rejected')`,
    ),
  ],
);

/** Durable context independent from the recent-tail compression lifecycle. */
export const agentContextPins = sqliteTable(
  "agent_context_pins",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => agentSessions.id, { onDelete: "cascade" }),
    /** Empty string denotes project/session scope; otherwise this is the episode scope id. */
    episodeId: text("episode_id").notNull().default(""),
    messageId: text("message_id").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    order: integer("ord").notNull().default(0),
    snapshot: text("snapshot").notNull(),
    contentHash: text("content_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("agent_context_pins_scope_message_unique").on(
      t.projectId,
      t.sessionId,
      t.episodeId,
      t.messageId,
    ),
    index("agent_context_pins_recall_idx").on(
      t.projectId,
      t.sessionId,
      t.episodeId,
      t.enabled,
      t.order,
    ),
    check("agent_context_pins_enabled_check", sql`${t.enabled} IN (0,1)`),
    check("agent_context_pins_order_check", sql`${t.order} >= 0`),
  ],
);

export const approvalEvents = sqliteTable(
  "approval_events",
  {
    id: text("id").primaryKey(),
    requestId: text("request_id").notNull(),
    projectId: text("project_id").notNull(),
    sessionId: text("session_id").notNull(),
    turnId: text("turn_id").notNull(),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").notNull(),
    toolArgsHash: text("tool_args_hash").notNull(),
    status: text("status").notNull(),
    expiresAt: integer("expires_at").notNull(),
    policyVersion: text("policy_version").notNull(),
    signature: text("signature").notNull(),
    actor: text("actor").notNull(),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("approval_events_idempotency_unique").on(t.requestId, t.status, t.signature),
    index("approval_events_request_idx").on(t.requestId, t.createdAt),
    index("approval_events_tool_call_idx").on(t.projectId, t.sessionId, t.turnId, t.toolCallId),
    index("approval_events_status_idx").on(t.status),
    // DB-level enum guards (mirror the app zod enums). Declared in schema so the
    // single baseline migration preserves them — previously only in migration 0017.
    check(
      "approval_events_status_check",
      sql`${t.status} IN ('requested','approved','denied','expired','invalidated')`,
    ),
    check("approval_events_actor_check", sql`${t.actor} IN ('system','user','policy')`),
  ],
);

export const skillRegistry = sqliteTable("skill_registry", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description").notNull().default(""),
  path: text("path").notNull(),
  md5: text("md5").notNull().default(""),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  version: integer("version").notNull().default(1),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Admin-configured scenario compositions. Rows shadow the code-defined builtin
 * scenarios by id (same pattern as user skills shadowing the builtin library);
 * deleting a row resets a builtin to its code default. `id` is the value
 * stored in projects.projectType.
 */
export const scenarioConfigs = sqliteTable("scenario_configs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  icon: text("icon").notNull().default("boxes"),
  /** 放出 — controls visibility at the project-creation entry only. */
  published: integer("published", { mode: "boolean" }).notNull().default(false),
  entryStageId: text("entry_stage_id"),
  /** JSON: { id, panel }[] referencing the stage capability catalog. */
  stages: text("stages", { mode: "json" }).notNull().$type<{ id: string; panel: boolean }[]>(),
  /** JSON: skill names injected for this scenario; empty = all enabled skills. */
  skills: text("skills", { mode: "json" }).notNull().$type<string[]>(),
  rolePrompt: text("role_prompt"),
  objectGraph: text("object_graph", { mode: "json" })
    .notNull()
    .$type<ScenarioObjectGraph>()
    .default({ objects: [], relations: [] }),
  stageGraph: text("stage_graph", { mode: "json" })
    .notNull()
    .$type<ScenarioStageGraph>()
    .default({ nodes: [], edges: [] }),
  capabilityBindings: text("capability_bindings", { mode: "json" })
    .notNull()
    .$type<ScenarioCapabilityBinding[]>()
    .default([]),
  reviewGates: text("review_gates", { mode: "json" })
    .notNull()
    .$type<ScenarioReviewGate[]>()
    .default([]),
  /** JSON: scenario-specific custom object capabilities (Phase 1.4). */
  customObjects: text("custom_objects", { mode: "json" })
    .notNull()
    .$type<CreativeObjectCapability[]>()
    .default([]),
  /** Inheritance: base scenario id this scenario extends (Phase 3.1). */
  extends: text("extends"),
  /** JSON: parameterized scenario definitions (Phase 3.1). */
  parameters: text("parameters", { mode: "json" })
    .notNull()
    .$type<ScenarioParameter[]>()
    .default([]),
  /** JSON: required provider kinds for this scenario (Phase 4.1). */
  requiredProviders: text("required_providers", { mode: "json" })
    .notNull()
    .$type<string[]>()
    .default([]),
  updatedAt: integer("updated_at").notNull(),
});

export const usageRecords = sqliteTable(
  "usage_records",
  {
    id: text("id").primaryKey(),
    /** null for calls not bound to a project (global/system scope) */
    projectId: text("project_id"),
    /** what triggered the call: agent_chat | task:<type> | provider_test | … */
    source: text("source").notNull().default(""),
    /** text | image | video | tts | other */
    serviceKind: text("service_kind").notNull().default("text"),
    providerId: text("provider_id").notNull().default(""),
    model: text("model").notNull().default(""),
    /** normalized execution purpose, e.g. agent_turn or structured_generation */
    purpose: text("purpose").notNull().default(""),
    maxOutputTokens: integer("max_output_tokens").notNull().default(0),
    timeoutMs: integer("timeout_ms").notNull().default(0),
    finishReason: text("finish_reason"),
    errorCode: text("error_code"),
    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
    /** 1 when the provider reported cache-read tokens for this request */
    cacheHit: integer("cache_hit", { mode: "boolean" }).notNull().default(false),
    /** non-token units (images, video seconds, tts characters) */
    units: real("units").notNull().default(0),
    costUsd: real("cost_usd").notNull().default(0),
    /** price | unknown — whether costUsd came from a known pricing table */
    costSource: text("cost_source").notNull().default("unknown"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("usage_project_idx").on(t.projectId),
    index("usage_created_idx").on(t.createdAt),
    index("usage_kind_idx").on(t.serviceKind),
  ],
);

export const comfyApiFiles = sqliteTable("comfy_api_files", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").notNull(), // image | video | audio
  json: text("json").notNull(),
  /** background adaptation lifecycle: adapting | ready | failed */
  status: text("status").notNull().default("ready"),
  errorReason: text("error_reason"),
  /** derived capability/mapping summary from the adaptation skill (JSON) */
  meta: text("meta"),
  createdAt: integer("created_at").notNull(),
});

/**
 * 技能路由矩阵行 — admin 配置行按 id shadow 代码内置行（同 scenario_configs 模式：
 * DELETE 覆盖行 = 重置内置）。条件列 null = 该维度不参与本行匹配；每个 slot 的
 * 维度组合与访问顺序由 apps/web skillRouting/slots.ts 唯一定义。
 */
export const skillRoutes = sqliteTable("skill_routes", {
  id: text("id").primaryKey(),
  slot: text("slot").notNull(),
  projectType: text("project_type"),
  targetKind: text("target_kind"),
  artStyle: text("art_style"),
  genre: text("genre"),
  modelRef: text("model_ref"),
  skillName: text("skill_name").notNull(),
  sectionKey: text("section_key"),
  priority: integer("priority").notNull().default(0),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at").notNull(),
});

// ---------------------------------------------------------------------------
// Unified production runs (contracts.md RUN) — the scene-neutral run record
// for all newly hosted creation. Plans stay in workspaces / version_snapshots;
// task leases stay in tasks; media bodies stay in the asset/candidate stores.
// Ownership: E commands (productionRunCommands.ts). Tables frozen in A-04 —
// later schema changes must go back through A.
// ---------------------------------------------------------------------------

/** One production commission. planId+planRevision is an immutable reference. */
export const productionRuns = sqliteTable(
  "production_runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** comic_drama | game_promo | ad_series */
    scenario: text("scenario").notNull(),
    planId: text("plan_id").notNull(),
    /** The plan revision this run started from — never mutated afterwards. */
    planRevision: integer("plan_revision").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    /** Run-row optimistic revision for CAS on commands. */
    revision: integer("revision").notNull().default(0),
    /** planning | running | paused | completed | cancelled | blocked */
    status: text("status").notNull().default("planning"),
    /** auto | preview | interactive */
    executionMode: text("execution_mode").notNull().default("auto"),
    expectedDeliverables: text("expected_deliverables", { mode: "json" })
      .notNull()
      .$type<string[]>()
      .default([]),
    /** Latest control request (pause/resume/cancel) with actor and reason. */
    controlIntent: text("control_intent", { mode: "json" }).$type<{
      action: string;
      reason?: string;
      actor: string;
      atMs: number;
    }>(),
    blockedReason: text("blocked_reason"),
    /** Startup idempotency: same requestId+requestHash replays the same run. */
    requestId: text("request_id").notNull(),
    requestHash: text("request_hash").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("production_runs_request_unique").on(t.projectId, t.requestId, t.requestHash),
    index("production_runs_project_idx").on(t.projectId),
    index("production_runs_status_idx").on(t.status, t.updatedAt),
  ],
);

/** Logical operations of one run; attempts share operationKey, tasks don't. */
export const productionOperations = sqliteTable(
  "production_operations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => productionRuns.id),
    operationKey: text("operation_key").notNull(),
    attempt: integer("attempt").notNull().default(1),
    inputHash: text("input_hash").notNull(),
    /** registered | queued | running | succeeded | failed | exhausted */
    state: text("state").notNull().default("registered"),
    /** Frozen request reference (generation snapshot id), when compiled. */
    snapshotRef: text("snapshot_ref"),
    /** Same-project task row executing this attempt (app-level association). */
    taskId: text("task_id"),
    /** Remote provider job handle for resume/recovery. */
    remoteHandle: text("remote_handle"),
    /** Deliverable/candidate ids produced by this attempt (JSON). */
    outputRefs: text("output_refs", { mode: "json" }).notNull().$type<string[]>().default([]),
    /**
     * When non-null, marks this operation as producing native combined
     * audio+video output. Values: "audio_video" for H3/Seedance output
     * that carries audio in the video stream; NULL for legacy operations
     * that produce video and audio separately (TTS + lipsync).
     */
    nativeOutputKind: text("native_output_kind"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("production_operations_attempt_unique").on(t.runId, t.operationKey, t.attempt),
    index("production_operations_project_idx").on(t.projectId),
    index("production_operations_state_idx").on(t.runId, t.state),
    index("production_operations_native_idx").on(t.runId, t.nativeOutputKind),
  ],
);

/**
 * Append-only run facts with an outbox marker that is separate from the body:
 * dispatched_at is mutable delivery state, the payload column is immutable.
 */
export const productionEvents = sqliteTable(
  "production_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => productionRuns.id),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    /** operation key this event belongs to, when operation-scoped. */
    operationId: text("operation_id"),
    payloadSchemaVersion: integer("payload_schema_version").notNull().default(1),
    payload: text("payload", { mode: "json" })
      .notNull()
      .$type<Record<string, unknown>>()
      .default({}),
    actor: text("actor"),
    /** Command idempotency: same requestId+requestHash never double-appends. */
    requestId: text("request_id"),
    requestHash: text("request_hash"),
    /** Outbox consumption marker — NOT part of the immutable fact body. */
    dispatchedAt: integer("dispatched_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("production_events_seq_unique").on(t.runId, t.seq),
    uniqueIndex("production_events_request_unique").on(t.runId, t.requestId, t.requestHash),
    index("production_events_outbox_idx").on(t.dispatchedAt, t.runId),
  ],
);

/**
 * Append-only budget vouchers. Corrections reference the voucher they adjust
 * (reversal_of → event_key); amounts are never updated in place. Unknown
 * amounts store amount_unknown=1 and leave amount_minor NULL — unknown ≠ 0.
 */
export const productionBudgetEvents = sqliteTable(
  "production_budget_events",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => productionRuns.id),
    operationKey: text("operation_key"),
    attempt: integer("attempt"),
    /** authorization | reservation | actual | release | correction */
    type: text("type").notNull(),
    currency: text("currency").notNull(),
    amountMinor: integer("amount_minor"),
    amountUnknown: integer("amount_unknown", { mode: "boolean" }).notNull().default(false),
    quoteVersion: text("quote_version"),
    sourceId: text("source_id"),
    eventKey: text("event_key").notNull().unique(),
    reversalOf: text("reversal_of"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("production_budget_events_run_idx").on(t.runId)],
);

// ---------------------------------------------------------------------------
// Model workflow node architecture tables (ON) — added 2026-09-07.
// These store the workflow / operation node definitions that the production
// run system (production_runs / production_operations) executes.
// Ownership: E commands (operationCommands.ts). See doc:
// docs/designs/2026-09-07-模型工作流节点架构设计.md
// ---------------------------------------------------------------------------

/** A workflow definition container. */
export const workflowDefinitions = sqliteTable(
  "workflow_definitions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    label: text("label").notNull().default(""),
    description: text("description").notNull().default(""),
    /** Current revision number — incremented on each save. */
    revision: integer("revision").notNull().default(0),
    /** draft | valid | stale | archived */
    state: text("state").notNull().default("draft"),
    /** Default binding fallback for child operations (JSON). */
    defaultBinding: text("default_binding", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    /** Budget: { hardCapMinor, currency } */
    budget: text("budget", { mode: "json" }).$type<Record<string, unknown>>().default({}),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("workflow_definitions_project_idx").on(t.projectId)],
);

/** A revision snapshot of an operation node definition. */
export const operationNodeRevisions = sqliteTable(
  "operation_node_revisions",
  {
    id: text("id").primaryKey(),
    /** The logical operation node id (stable across revisions). */
    operationId: text("operation_id").notNull(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflowDefinitions.id),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    revision: integer("revision").notNull(),
    category: text("category").notNull(),
    kind: text("kind"),
    label: text("label").notNull().default(""),
    description: text("description").notNull().default(""),
    /** Ports JSON array: [{ portId, direction, mediaType, cardinality, required }] */
    ports: text("ports", { mode: "json" }).notNull().$type<unknown[]>().default([]),
    /** Max attempts before node is exhausted. */
    maxAttempts: integer("max_attempts").notNull().default(3),
    /** True for TTS/lipsync nodes kept only for pre-existing graphs (D-…). */
    legacyOnly: integer("legacy_only", { mode: "boolean" }).notNull().default(false),
    /** When condition for conditional activation (JSON). */
    when: text("when_condition", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    state: text("state").notNull().default("draft"),
    /** Snapshot of the execution binding at revision time (JSON). */
    bindingSnapshot: text("binding_snapshot", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    /** Snapshot of the prompt revision id. */
    promptRevisionId: text("prompt_revision_id"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("op_node_revisions_workflow_op_rev_unique").on(
      t.workflowId,
      t.operationId,
      t.revision,
    ),
    index("op_node_revisions_project_idx").on(t.projectId),
    index("op_node_revisions_workflow_idx").on(t.workflowId),
  ],
);

/** Edges between nodes in a workflow definition. */
export const operationEdges = sqliteTable(
  "operation_edges",
  {
    id: text("id").primaryKey(),
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflowDefinitions.id),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    /** contains | data | depends_on | review_required | reference | layout */
    type: text("type").notNull(),
    sourceNodeId: text("source_node_id").notNull(),
    sourcePortId: text("source_port_id"),
    targetNodeId: text("target_node_id").notNull(),
    targetPortId: text("target_port_id"),
    /** Optional condition JSON. */
    condition: text("condition", { mode: "json" })
      .$type<Record<string, unknown> | null>()
      .default(null),
    label: text("label").notNull().default(""),
    ordinal: integer("ordinal").notNull().default(0),
    revision: integer("revision").notNull().default(1),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("operation_edges_project_idx").on(t.projectId),
    index("operation_edges_source_idx").on(t.sourceNodeId),
    index("operation_edges_target_idx").on(t.targetNodeId),
  ],
);

/** Durable idempotency receipts for workflow definition commands, scoped to project. */
export const operationCommandReceipts = sqliteTable(
  "operation_command_receipts",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    requestId: text("request_id").notNull(),
    command: text("command").notNull(),
    requestHash: text("request_hash").notNull(),
    result: text("result", { mode: "json" }).notNull().$type<unknown>(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("operation_command_receipts_request_unique").on(t.projectId, t.requestId)],
);
