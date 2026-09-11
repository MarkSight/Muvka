import { z } from "zod";

/**
 * The versioned creative plan shared by the three production scenarios
 * (comic_drama / game_promo / ad_series). One plan is the semantic source of
 * truth for one production commission; storyboards and tracks remain
 * executable projections of it (see docs/designs/2026-09-06-统一创作生产系统设计.md §11).
 *
 * Rules frozen here for every scenario:
 * - `format` / `schemaVersion` / `revision` are mandatory — a plan without an
 *   explicit version is rejected, never guessed.
 * - `scenario` blocks are a strict discriminated union: comic_drama carries
 *   scenes + lines, game_promo separates real gameplay proof from concept
 *   shots, ad_series grounds product claims in sourced facts.
 * - All durations are integer milliseconds. Rational fps + frame indices are
 *   the precise media boundary; provider seconds / frame grids convert only at
 *   the adapter edge, never inside the plan.
 * - Anchors reference existing asset versions (assetId + revision +
 *   contentHash); media bodies are never copied into the plan.
 * - Facts carry value / source / status; user confirmation alone never
 *   promotes an inferred fact to verified.
 *
 * Backward compatibility: the plan kind can be stored and read as either
 * "shooting_plan" (legacy) or "视听创作方案" (new Audio-Visual Creative Plan).
 * The new format extends the base schema with intent/shotLevel/executionLevel
 * sections. All new fields are optional — old "shooting_plan" documents remain
 * fully readable.
 */

// ---------------------------------------------------------------------------
// Display name — "视听创作方案" (Audio-Visual Creative Plan)
// ---------------------------------------------------------------------------

/** Chinese display name for the Audio-Visual Creative Plan. */
export const CREATIVE_PLAN_DISPLAY_NAME = "视听创作方案" as const;
/** English display name for the Audio-Visual Creative Plan. */
export const CREATIVE_PLAN_DISPLAY_NAME_EN = "Audio-Visual Creative Plan" as const;
/** Aliases for backward-compatible plan kind reads. */
export const CREATIVE_PLAN_READ_ALIASES = ["shooting_plan", "视听创作方案"] as const;

// ---------------------------------------------------------------------------
// Shared serializable result contract (contracts.md 共同约定). Later production
// modules (media/run/quality) reuse this shape instead of redefining one.
// ---------------------------------------------------------------------------

/** The six shared input-error classes; every class must keep a negative fixture. */
export const PRODUCTION_ERROR_CODES = [
  "invalid_input",
  "out_of_range",
  "reference_unavailable",
  "stale_revision",
  "unsupported_version",
  "invalid_unit",
] as const;
export type ProductionErrorCode = (typeof PRODUCTION_ERROR_CODES)[number];

/** Serializable `ok/value` or `ok:false/code/recoverable/details` result. */
export type ProductionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: ProductionErrorCode;
      message: string;
      recoverable: boolean;
      details: Record<string, unknown>;
    };

export function productionOk<T>(value: T): ProductionResult<T> {
  return { ok: true, value };
}

export function productionError<T>(
  code: ProductionErrorCode,
  message: string,
  options?: { recoverable?: boolean; details?: Record<string, unknown> },
): ProductionResult<T> {
  return {
    ok: false,
    code,
    message,
    recoverable: options?.recoverable ?? true,
    details: options?.details ?? {},
  };
}

// ---------------------------------------------------------------------------
// Numeric boundaries — defined once here; consumers must reject, not truncate.
// ---------------------------------------------------------------------------

/** Hard ceiling for any single duration expressed in the plan (15 minutes). */
export const CREATIVE_PLAN_MAX_DURATION_MS = 15 * 60 * 1000;
export const CREATIVE_PLAN_MAX_FACTS = 2000;
export const CREATIVE_PLAN_MAX_ANCHORS = 500;
export const CREATIVE_PLAN_MAX_SCENES = 1000;
export const CREATIVE_PLAN_MAX_LINES_PER_SCENE = 500;
export const CREATIVE_PLAN_MAX_SHOTS = 5000;
export const CREATIVE_PLAN_MAX_GROUPS = 2000;
export const CREATIVE_PLAN_MAX_DELIVERABLES = 500;
export const CREATIVE_PLAN_MAX_CONSTRAINTS = 200;
export const CREATIVE_PLAN_MAX_PATCH_OPS = 500;
/** Longest free-text field in a plan (the brief idea carries the user's words). */
export const CREATIVE_PLAN_MAX_TEXT = 20000;

export const PositiveIntSchema = z.number().int().positive();
export const NonNegativeIntSchema = z.number().int().nonnegative();

export const PlanIdSchema = z.string().min(1).max(128);

export const PlanTextSchema = (max: number) => z.string().max(max);

// ---------------------------------------------------------------------------
// Version + scenario discriminators
// ---------------------------------------------------------------------------

export const CREATIVE_PLAN_FORMAT = "creative_plan_v1" as const;
export const CREATIVE_PLAN_SCHEMA_VERSION = 1 as const;
export const CreativePlanFormatSchema = z.literal(CREATIVE_PLAN_FORMAT);
export const CreativePlanSchemaVersionSchema = z.literal(CREATIVE_PLAN_SCHEMA_VERSION);

export const PlanScenarioSchema = z.enum(["comic_drama", "game_promo", "ad_series"]);
export type PlanScenario = z.infer<typeof PlanScenarioSchema>;

// ---------------------------------------------------------------------------
// Brief — idea / source (idea | novel | mixed) / goal / locale / constraints
// ---------------------------------------------------------------------------

/**
 * Explicit brief source. `idea` = original creation (no novel required);
 * `novel` = adaptation of an existing novel; `mixed` = original idea plus
 * novel material. The source is stated by the plan, never inferred from a
 * scenario object graph (that legacy inference lives in scenario.ts only).
 */
export const IdeaSourceSchema = z.object({ kind: z.literal("idea") }).strict();
export const NovelSourceSchema = z
  .object({
    kind: z.literal("novel"),
    novelId: PlanIdSchema,
    chapterIds: z.array(PlanIdSchema).max(5000).default([]),
  })
  .strict();
export const MixedSourceSchema = z
  .object({
    kind: z.literal("mixed"),
    novelId: PlanIdSchema,
    chapterIds: z.array(PlanIdSchema).max(5000).default([]),
  })
  .strict();
export const PlanSourceSchema = z.discriminatedUnion("kind", [
  IdeaSourceSchema,
  NovelSourceSchema,
  MixedSourceSchema,
]);
export type PlanSource = z.infer<typeof PlanSourceSchema>;
export type IdeaSource = z.infer<typeof IdeaSourceSchema>;
export type NovelSource = z.infer<typeof NovelSourceSchema>;
export type MixedSource = z.infer<typeof MixedSourceSchema>;

export const PlanConstraintSchema = z
  .object({
    id: PlanIdSchema,
    /** Hard constraint the production must respect, e.g. "品牌名不得改写". */
    text: z.string().min(1).max(2000),
  })
  .strict();
export type PlanConstraint = z.infer<typeof PlanConstraintSchema>;

/** BCP-47-ish content language, kept separate from any UI locale. */
const ContentLocaleSchema = z.string().regex(/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/, {
  message: "brief.contentLocale must be a BCP-47 tag",
});

export const PlanBriefSchema = z
  .object({
    /** The user's own words for what to make. */
    idea: z.string().min(1).max(CREATIVE_PLAN_MAX_TEXT),
    source: PlanSourceSchema,
    goal: z.string().min(1).max(2000),
    contentLocale: ContentLocaleSchema,
    constraints: z.array(PlanConstraintSchema).max(CREATIVE_PLAN_MAX_CONSTRAINTS).default([]),
  })
  .strict();
export type PlanBrief = z.infer<typeof PlanBriefSchema>;

// ---------------------------------------------------------------------------
// Facts — value + source + status; status is never user-promotable to verified
// ---------------------------------------------------------------------------

/**
 * - provided_unverified: user supplied it, no independent confirmation.
 * - verified: confirmed by an evidence source (not merely "按这个拍").
 * - creative_setting: authored story setting, true by authorial decision.
 * - inferred: system deduction; must stay labelled as such.
 * - unknown: deliberately missing; write unknown, never a placeholder fact.
 */
export const FactStatusSchema = z.enum([
  "provided_unverified",
  "verified",
  "creative_setting",
  "inferred",
  "unknown",
]);
export type FactStatus = z.infer<typeof FactStatusSchema>;

export const FactSchema = z
  .object({
    id: PlanIdSchema,
    value: z.union([z.string().max(2000), z.number(), z.boolean()]),
    /** Provenance: user input, URL, chapter reference, system inference, … */
    source: PlanTextSchema(2000),
    status: FactStatusSchema,
    note: PlanTextSchema(2000).optional(),
  })
  .strict();
export type Fact = z.infer<typeof FactSchema>;

// ---------------------------------------------------------------------------
// Anchors — stable identity/style/scene/voice references to asset versions
// ---------------------------------------------------------------------------

export const AnchorKindSchema = z.enum(["identity", "style", "scene", "voice"]);
export type AnchorKind = z.infer<typeof AnchorKindSchema>;

export const AnchorRefSchema = z
  .object({
    id: PlanIdSchema,
    kind: AnchorKindSchema,
    /** Existing asset this anchor pins; media bodies are not copied here. */
    assetId: PlanIdSchema,
    candidateId: PlanIdSchema.optional(),
    /** Asset revision this anchor is bound to (≥ 1: a real version). */
    revision: PositiveIntSchema,
    /** Content hash of the pinned media; empty hashes cannot anchor. */
    contentHash: z.string().min(1).max(256),
    /** Aspects that must never drift, e.g. ["face", "packaging_structure"]. */
    immutableParts: z.array(z.string().min(1).max(200)).max(64).default([]),
    /** Aspects allowed to change per shot/episode, e.g. ["outfit", "lighting"]. */
    mutableParts: z.array(z.string().min(1).max(200)).max(64).default([]),
  })
  .strict();
export type AnchorRef = z.infer<typeof AnchorRefSchema>;

// ---------------------------------------------------------------------------
// Story blocks — strictly discriminated per scenario
// ---------------------------------------------------------------------------

export const ComicLineSchema = z
  .object({
    id: PlanIdSchema,
    /** Speaker character id; narration may use a dedicated speaker id. */
    speakerCharacterId: PlanIdSchema,
    text: z.string().min(1).max(2000),
  })
  .strict();
export type ComicLine = z.infer<typeof ComicLineSchema>;

export const ComicSceneSchema = z
  .object({
    id: PlanIdSchema,
    title: PlanTextSchema(200).default(""),
    summary: z.string().min(1).max(4000),
    characterIds: z.array(PlanIdSchema).max(100).default([]),
    lines: z.array(ComicLineSchema).max(CREATIVE_PLAN_MAX_LINES_PER_SCENE).default([]),
    location: PlanTextSchema(200).default(""),
  })
  .strict();
export type ComicScene = z.infer<typeof ComicSceneSchema>;

export const ComicStorySchema = z
  .object({ scenes: z.array(ComicSceneSchema).min(1).max(CREATIVE_PLAN_MAX_SCENES) })
  .strict();
export type ComicStory = z.infer<typeof ComicStorySchema>;

/** Game promo scene kinds; `real_gameplay_proof` vs everything else is the
 * real-evidence / concept-performance boundary that must never blur. */
export const GamePromoSceneKindSchema = z.enum([
  "hook",
  "selling_point",
  "real_gameplay_proof",
  "concept",
  "brand_end",
  "cta",
]);
export type GamePromoSceneKind = z.infer<typeof GamePromoSceneKindSchema>;

export const GamePromoSceneSchema = z
  .object({
    id: PlanIdSchema,
    kind: GamePromoSceneKindSchema,
    description: z.string().min(1).max(4000),
    /** Real gameplay segment: the trusted capture this scene uses directly. */
    proofAssetId: PlanIdSchema.optional(),
    sellingPoint: PlanTextSchema(2000).optional(),
  })
  .strict()
  .superRefine((scene, ctx) => {
    if (scene.kind === "real_gameplay_proof" && scene.proofAssetId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofAssetId"],
        message: "real_gameplay_proof_requires_proof_asset",
      });
    }
    if (scene.kind !== "real_gameplay_proof" && scene.proofAssetId !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proofAssetId"],
        message: "proof_asset_only_allowed_for_real_gameplay_proof",
      });
    }
  });
export type GamePromoScene = z.infer<typeof GamePromoSceneSchema>;

export const GamePromoStorySchema = z
  .object({
    /** One main goal per film — not six promo templates stitched together. */
    primaryGoal: z.string().min(1).max(2000),
    /** The single primary selling point this film proves. */
    sellingPoint: z.string().min(1).max(2000),
    scenes: z.array(GamePromoSceneSchema).min(1).max(CREATIVE_PLAN_MAX_SCENES),
    cta: z.object({ text: z.string().min(1).max(500) }).strict(),
  })
  .strict();
export type GamePromoStory = z.infer<typeof GamePromoStorySchema>;

export const ProductSceneKindSchema = z.enum(["situation", "product_demo", "brand", "cta"]);
export type ProductSceneKind = z.infer<typeof ProductSceneKindSchema>;

export const ProductSceneSchema = z
  .object({
    id: PlanIdSchema,
    kind: ProductSceneKindSchema,
    description: z.string().min(1).max(4000),
    /** Objective claims must cite plan facts (value/source/status kept there). */
    factIds: z.array(PlanIdSchema).max(200).default([]),
  })
  .strict();
export type ProductScene = z.infer<typeof ProductSceneSchema>;

export const ProductPromoStorySchema = z
  .object({
    productName: z.string().min(1).max(200),
    /** Brand texts/colors/never-change items, e.g. exact logo wording. */
    brandConstraints: z.array(z.string().min(1).max(500)).max(50).default([]),
    scenes: z.array(ProductSceneSchema).min(1).max(CREATIVE_PLAN_MAX_SCENES),
    cta: z.object({ text: z.string().min(1).max(500) }).strict(),
  })
  .strict();
export type ProductPromoStory = z.infer<typeof ProductPromoStorySchema>;

export const PlanStorySchema = z.union([
  ComicStorySchema,
  GamePromoStorySchema,
  ProductPromoStorySchema,
]);
export type PlanStory = z.infer<typeof PlanStorySchema>;

// ---------------------------------------------------------------------------
// Time — integer ms everywhere; rational fps + frame indices at media edges
// ---------------------------------------------------------------------------

/** Rational frame rate (e.g. 24000/1001 ≈ 23.976) to avoid fps drift. */
export const RationalFpsSchema = z
  .object({ num: PositiveIntSchema, den: PositiveIntSchema })
  .strict()
  .refine(({ num, den }) => num / den <= 1000, { message: "fps_out_of_range" });
export type RationalFps = z.infer<typeof RationalFpsSchema>;

/**
 * Shot timing is *intent* in the plan (start/duration in integer ms); the
 * final edit timeline owns the authoritative values. Negative or fractional
 * ms are rejected — never truncated.
 */
export const ShotTimingSchema = z
  .object({
    startMs: NonNegativeIntSchema.optional(),
    durationMs: PositiveIntSchema.optional(),
  })
  .strict()
  .refine(
    ({ startMs, durationMs }) =>
      (startMs === undefined || startMs <= CREATIVE_PLAN_MAX_DURATION_MS) &&
      (durationMs === undefined || durationMs <= CREATIVE_PLAN_MAX_DURATION_MS),
    { message: "shot_timing_out_of_range" },
  );
export type ShotTiming = z.infer<typeof ShotTimingSchema>;

/**
 * Precise media boundary for reuse/edit/extend sources: integer ms plus
 * rational fps and frame indices. Provider-native units convert at adapters.
 */
export const MediaBoundarySchema = z
  .object({
    durationMs: PositiveIntSchema,
    fps: RationalFpsSchema,
    startFrame: NonNegativeIntSchema,
    frameCount: PositiveIntSchema,
  })
  .strict();
export type MediaBoundary = z.infer<typeof MediaBoundarySchema>;

// ---------------------------------------------------------------------------
// Shots & generation groups
// ---------------------------------------------------------------------------

export const ShotSchema = z
  .object({
    id: PlanIdSchema,
    /** Must reference a scene in the scenario story block. */
    sceneId: PlanIdSchema,
    goal: PlanTextSchema(2000).default(""),
    action: z.string().min(1).max(4000),
    /** Lines this shot speaks; must reference story lines (comic_drama). */
    lineIds: z.array(PlanIdSchema).max(100).default([]),
    /** State before/after for continuity (outfit, injuries, props in hand). */
    beforeState: PlanTextSchema(2000).optional(),
    afterState: PlanTextSchema(2000).optional(),
    timing: ShotTimingSchema.default({}),
    cameraIntent: PlanTextSchema(1000).default(""),
  })
  .strict();
export type Shot = z.infer<typeof ShotSchema>;

/**
 * How a group asks the model to produce media. The union is closed; hybrid
 * shapes that fake two capabilities in one request are not expressible.
 */
export const GenerationModeSchema = z.enum([
  "text",
  "first",
  "last",
  "first_last",
  "reference",
  "edit",
  "extend",
  "fl2va",
  "ref2va",
]);
export type GenerationMode = z.infer<typeof GenerationModeSchema>;

/**
 * H3-specific sub-mode values for deployment-level mode selection.
 * - `fl2va`: H3 local frame-latent-to-video-audio (text/first/last/first_last)
 * - `ref2va`: H3 local reference-to-video-audio (reference images/videos/audio)
 * These are deployment binding hints, not standalone generation modes.
 */
export const H3ModeSchema = z.enum(["fl2va", "ref2va"]);
export type H3Mode = z.infer<typeof H3ModeSchema>;

// ---------------------------------------------------------------------------
// 视听创作方案 — Intent / ShotLevel / ExecutionLevel sections
// These are optional top-level extensions to the CreativePlan. Old
// "shooting_plan" documents omit them; new "视听创作方案" documents carry them.
// ---------------------------------------------------------------------------

/** Intent layer: creative goal, audience, narrative unit. */
export const CreativePlanIntentSchema = z
  .object({
    /** One-sentence creative goal for this narrative unit. */
    goal: z.string().min(1).max(2000),
    /** Target audience description. */
    audience: z.string().max(500).default(""),
    /** Narrative unit identifier (e.g. "act_1", "chapter_3"). */
    narrativeUnit: z.string().max(500).default(""),
  })
  .strict();
export type CreativePlanIntent = z.infer<typeof CreativePlanIntentSchema>;

/** Shot-level section: rhythm, action, camera, material refs, sound intent, duration. */
export const ShotLevelSectionSchema = z
  .object({
    /** Shot rhythm description (e.g. "快速切换，每2秒一切"). */
    shotRhythm: z.string().max(500).default(""),
    /** On-screen action and character movement. */
    action: z.string().max(4000).default(""),
    /** Camera movement intent (e.g. "推近", "摇摄"). */
    cameraMovement: z.string().max(500).default(""),
    /** Material reference ids bound to this unit. */
    materialReferenceIds: z.array(PlanIdSchema).max(50).default([]),
    /** Sound intent description (diegetic, ambient, reference audio role). */
    soundIntent: z.string().max(1000).default(""),
    /** Expected duration in milliseconds. */
    expectedDurationMs: PositiveIntSchema.optional(),
  })
  .strict();
export type ShotLevelSection = z.infer<typeof ShotLevelSectionSchema>;

/** Execution-level section: model/deployment binding, mode, segments, gate, budget. */
export const ExecutionLevelSectionSchema = z
  .object({
    /** Model identifier or deployment binding (e.g. "h3.local.comfy.fl2va"). */
    modelBinding: z.string().max(200).default(""),
    /** Deployment target (e.g. "comfyui_local", "minimax_cloud"). */
    deployment: z.string().max(200).default(""),
    /** Generation mode for this execution unit. */
    mode: GenerationModeSchema.optional(),
    /** H3-specific sub-mode, when applicable. */
    h3Mode: H3ModeSchema.optional(),
    /** Duration segment boundaries in milliseconds. */
    durationSegmentsMs: z.array(PositiveIntSchema).max(20).default([]),
    /** Acceptance gate description (e.g. "联合音画质检通过"). */
    acceptanceGate: z.string().max(500).default(""),
    /** Budget or cost cap for this execution unit. */
    budget: z.string().max(500).default(""),
  })
  .strict();
export type ExecutionLevelSection = z.infer<typeof ExecutionLevelSectionSchema>;

export const GenerationGroupSchema = z
  .object({
    id: PlanIdSchema,
    /** Shots covered by one generation segment; never counted as N videos. */
    shotIds: z.array(PlanIdSchema).min(1).max(CREATIVE_PLAN_MAX_SHOTS),
    mode: GenerationModeSchema,
    /** Plan target duration in ms; the provider-actual duration is recorded
     * separately on the generation snapshot, not here. */
    targetDurationMs: PositiveIntSchema,
    anchorIds: z.array(PlanIdSchema).max(50).default([]),
    /** Frame-exact boundary when the group edits/extends an existing media. */
    sourceMedia: MediaBoundarySchema.optional(),
    notes: PlanTextSchema(2000).default(""),
  })
  .strict()
  .refine(({ targetDurationMs }) => targetDurationMs <= CREATIVE_PLAN_MAX_DURATION_MS, {
    message: "generation_group_duration_out_of_range",
  })
  .refine(
    ({ mode, sourceMedia }) => (mode !== "edit" && mode !== "extend") || sourceMedia !== undefined,
    { message: "edit_extend_requires_source_media" },
  );
export type GenerationGroup = z.infer<typeof GenerationGroupSchema>;

// ---------------------------------------------------------------------------
// Deliverables — main / episode / variant / attachment; attachments never gate
// ---------------------------------------------------------------------------

export const DeliverableKindSchema = z.enum(["main", "episode", "variant", "attachment"]);
export type DeliverableKind = z.infer<typeof DeliverableKindSchema>;

export const DeliverableAudioSpecSchema = z
  .object({
    dialogue: z.boolean().default(false),
    narration: z.boolean().default(false),
    music: z.boolean().default(false),
    sfx: z.boolean().default(false),
    subtitles: z.boolean().default(false),
  })
  .strict();
export type DeliverableAudioSpec = z.infer<typeof DeliverableAudioSpecSchema>;

export const DeliverableSpecSchema = z
  .object({
    id: PlanIdSchema,
    kind: DeliverableKindSchema,
    /** Episode number for episodic deliverables. */
    episode: PositiveIntSchema.optional(),
    /** Derived variant name (hook_b / vertical / locale …). */
    variant: z.string().min(1).max(100).optional(),
    order: NonNegativeIntSchema,
    requiredShotIds: z.array(PlanIdSchema).max(CREATIVE_PLAN_MAX_SHOTS).default([]),
    /** Deterministic overlay layers this deliverable needs, e.g. cta_overlay. */
    requiredLayers: z.array(z.string().min(1).max(100)).max(50).default([]),
    audio: DeliverableAudioSpecSchema.default({}),
    spec: z
      .object({
        widthPx: PositiveIntSchema,
        heightPx: PositiveIntSchema,
        fps: RationalFpsSchema.optional(),
        container: z.enum(["mp4", "mov", "webm", "gif"]).default("mp4"),
      })
      .strict(),
    /** Optional attachments are never a prerequisite of the main film. */
    required: z.boolean().default(true),
  })
  .strict()
  .superRefine((deliverable, ctx) => {
    if (deliverable.kind === "attachment" && deliverable.required) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["required"],
        message: "attachment_must_not_be_required",
      });
    }
  });
export type DeliverableSpec = z.infer<typeof DeliverableSpecSchema>;

// ---------------------------------------------------------------------------
// CreativePlan — strict discriminated union on scenario
// ---------------------------------------------------------------------------

const CreativePlanBaseSchema = z
  .object({
    format: CreativePlanFormatSchema,
    schemaVersion: CreativePlanSchemaVersionSchema,
    projectId: PlanIdSchema,
    planId: PlanIdSchema,
    /** planVersion: mandatory CAS revision, incremented per commit. */
    revision: NonNegativeIntSchema,
    brief: PlanBriefSchema,
    facts: z.array(FactSchema).max(CREATIVE_PLAN_MAX_FACTS).default([]),
    anchors: z.array(AnchorRefSchema).max(CREATIVE_PLAN_MAX_ANCHORS).default([]),
    shots: z.array(ShotSchema).max(CREATIVE_PLAN_MAX_SHOTS).default([]),
    groups: z.array(GenerationGroupSchema).max(CREATIVE_PLAN_MAX_GROUPS).default([]),
    deliverables: z.array(DeliverableSpecSchema).max(CREATIVE_PLAN_MAX_DELIVERABLES).default([]),
    // --- 视听创作方案 extensions (optional, for backward compatibility) ---
    /** Intent layer: creative goal, audience, narrative unit. */
    intent: CreativePlanIntentSchema.optional(),
    /** Shot-level section per narrative unit. */
    shotLevel: z.array(ShotLevelSectionSchema).max(1000).optional(),
    /** Execution-level section per generation unit. */
    executionLevel: z.array(ExecutionLevelSectionSchema).max(1000).optional(),
    /** Plan kind alias for backward-compatible reads. */
    planKind: z.enum(CREATIVE_PLAN_READ_ALIASES).optional(),
  })
  .strict();

export const CreativePlanSchema = z.discriminatedUnion("scenario", [
  CreativePlanBaseSchema.extend({ scenario: z.literal("comic_drama"), story: ComicStorySchema }),
  CreativePlanBaseSchema.extend({ scenario: z.literal("game_promo"), story: GamePromoStorySchema }),
  CreativePlanBaseSchema.extend({
    scenario: z.literal("ad_series"),
    story: ProductPromoStorySchema,
  }),
]);
export type CreativePlan = z.infer<typeof CreativePlanSchema>;

// ---------------------------------------------------------------------------
// PlanPatch — typed block-level ops for preview/CAS commit (D consumes these)
// ---------------------------------------------------------------------------

const UpsertLimit = <T extends z.ZodTypeAny>(schema: T, max: number) =>
  z.array(schema).min(1).max(max);

export const PlanPatchOpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set_brief"), brief: PlanBriefSchema }).strict(),
  z.object({ op: z.literal("set_story"), story: PlanStorySchema }).strict(),
  z
    .object({
      op: z.literal("upsert_facts"),
      facts: UpsertLimit(FactSchema, CREATIVE_PLAN_MAX_FACTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_facts"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_FACTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_anchors"),
      anchors: UpsertLimit(AnchorRefSchema, CREATIVE_PLAN_MAX_ANCHORS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_anchors"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_ANCHORS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_shots"),
      shots: UpsertLimit(ShotSchema, CREATIVE_PLAN_MAX_SHOTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_shots"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_SHOTS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_groups"),
      groups: UpsertLimit(GenerationGroupSchema, CREATIVE_PLAN_MAX_GROUPS),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_groups"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_GROUPS),
    })
    .strict(),
  z
    .object({
      op: z.literal("upsert_deliverables"),
      deliverables: UpsertLimit(DeliverableSpecSchema, CREATIVE_PLAN_MAX_DELIVERABLES),
    })
    .strict(),
  z
    .object({
      op: z.literal("remove_deliverables"),
      ids: UpsertLimit(PlanIdSchema, CREATIVE_PLAN_MAX_DELIVERABLES),
    })
    .strict(),
]);
export type PlanPatchOp = z.infer<typeof PlanPatchOpSchema>;

/**
 * A proposed plan revision. `baseRevision` is the CAS expectation: commit
 * applies only when the current plan revision still equals it; preview and
 * affected-id computation are pure so D can cost/approve without mutation.
 */
export const PlanPatchSchema = z
  .object({
    patchId: PlanIdSchema,
    planId: PlanIdSchema,
    baseRevision: NonNegativeIntSchema,
    summary: z.string().min(1).max(2000),
    ops: z.array(PlanPatchOpSchema).min(1).max(CREATIVE_PLAN_MAX_PATCH_OPS),
  })
  .strict();
export type PlanPatch = z.infer<typeof PlanPatchSchema>;

/** Deterministic affected-id projection for a patch (previewPlanPatch basis). */
export function planPatchAffectedIds(patch: PlanPatch): {
  brief: boolean;
  story: boolean;
  facts: string[];
  anchors: string[];
  shots: string[];
  groups: string[];
  deliverables: string[];
} {
  const acc = {
    brief: false,
    story: false,
    facts: [] as string[],
    anchors: [] as string[],
    shots: [] as string[],
    groups: [] as string[],
    deliverables: [] as string[],
  };
  for (const op of patch.ops) {
    switch (op.op) {
      case "set_brief":
        acc.brief = true;
        break;
      case "set_story":
        acc.story = true;
        break;
      case "upsert_facts":
        acc.facts.push(...op.facts.map((f) => f.id));
        break;
      case "remove_facts":
        acc.facts.push(...op.ids);
        break;
      case "upsert_anchors":
        acc.anchors.push(...op.anchors.map((a) => a.id));
        break;
      case "remove_anchors":
        acc.anchors.push(...op.ids);
        break;
      case "upsert_shots":
        acc.shots.push(...op.shots.map((s) => s.id));
        break;
      case "remove_shots":
        acc.shots.push(...op.ids);
        break;
      case "upsert_groups":
        acc.groups.push(...op.groups.map((g) => g.id));
        break;
      case "remove_groups":
        acc.groups.push(...op.ids);
        break;
      case "upsert_deliverables":
        acc.deliverables.push(...op.deliverables.map((d) => d.id));
        break;
      case "remove_deliverables":
        acc.deliverables.push(...op.ids);
        break;
    }
  }
  return acc;
}

// ---------------------------------------------------------------------------
// validateCreativePlan — schema + in-plan reference integrity, pure
// ---------------------------------------------------------------------------

interface ZodIssueLike {
  code?: string;
  path?: (string | number)[];
  message?: string;
}

function classifyPlanIssues(issues: ZodIssueLike[]): ProductionErrorCode {
  const touchesVersion = issues.some((issue) => {
    const path = issue.path ?? [];
    return path[0] === "format" || path[0] === "schemaVersion";
  });
  if (touchesVersion) return "unsupported_version";
  if (issues.some((issue) => issue.code === "too_small" || issue.code === "too_big")) {
    return "out_of_range";
  }
  return "invalid_input";
}

/** Collect ids by field across all three scenario branches via the union type. */
function storySceneIds(story: PlanStory): string[] {
  if ("scenes" in story) return story.scenes.map((scene) => scene.id);
  return [];
}

function storyLineIds(story: PlanStory): string[] {
  if ("scenes" in story) {
    return story.scenes.flatMap((scene) => ("lines" in scene ? scene.lines.map((l) => l.id) : []));
  }
  return [];
}

function findDuplicates(ids: string[]): string[] {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dupes.add(id);
    seen.add(id);
  }
  return [...dupes];
}

function checkMissing(references: string[], known: Set<string>): string[] {
  return references.filter((id) => !known.has(id));
}

/**
 * Validate one serialized plan candidate: strict schema parse plus in-plan
 * reference integrity. Pure — persistence, asset existence and ownership are
 * the command layer's job (D), not this function's.
 */
export function validateCreativePlan(input: unknown): ProductionResult<CreativePlan> {
  const parsed = CreativePlanSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues as ZodIssueLike[];
    return productionError(classifyPlanIssues(issues), "creative plan schema validation failed", {
      details: {
        issues: issues.slice(0, 20).map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      },
    });
  }
  const plan = parsed.data;

  const duplicateShotIds = findDuplicates(plan.shots.map((shot) => shot.id));
  if (duplicateShotIds.length > 0) {
    return productionError("invalid_input", "duplicate shot ids", {
      details: { duplicateShotIds },
    });
  }
  const duplicateGroupIds = findDuplicates(plan.groups.map((group) => group.id));
  if (duplicateGroupIds.length > 0) {
    return productionError("invalid_input", "duplicate generation group ids", {
      details: { duplicateGroupIds },
    });
  }
  const duplicateDeliverableIds = findDuplicates(plan.deliverables.map((d) => d.id));
  if (duplicateDeliverableIds.length > 0) {
    return productionError("invalid_input", "duplicate deliverable ids", {
      details: { duplicateDeliverableIds },
    });
  }
  const duplicateFactIds = findDuplicates(plan.facts.map((fact) => fact.id));
  if (duplicateFactIds.length > 0) {
    return productionError("invalid_input", "duplicate fact ids", {
      details: { duplicateFactIds },
    });
  }
  const duplicateAnchorIds = findDuplicates(plan.anchors.map((anchor) => anchor.id));
  if (duplicateAnchorIds.length > 0) {
    return productionError("invalid_input", "duplicate anchor ids", {
      details: { duplicateAnchorIds },
    });
  }

  const sceneIds = new Set(storySceneIds(plan.story));
  const lineIds = new Set(storyLineIds(plan.story));
  const shotIds = new Set(plan.shots.map((shot) => shot.id));
  const anchorIds = new Set(plan.anchors.map((anchor) => anchor.id));
  const factIds = new Set(plan.facts.map((fact) => fact.id));

  const missingScenes = checkMissing(
    plan.shots.map((shot) => shot.sceneId),
    sceneIds,
  );
  if (missingScenes.length > 0) {
    return productionError("reference_unavailable", "shots reference unknown scenes", {
      details: { missingSceneIds: [...new Set(missingScenes)] },
    });
  }
  const missingLines = checkMissing(
    plan.shots.flatMap((shot) => shot.lineIds),
    lineIds,
  );
  if (missingLines.length > 0) {
    return productionError("reference_unavailable", "shots reference unknown lines", {
      details: { missingLineIds: [...new Set(missingLines)] },
    });
  }
  const missingGroupShots = checkMissing(
    plan.groups.flatMap((group) => group.shotIds),
    shotIds,
  );
  if (missingGroupShots.length > 0) {
    return productionError("reference_unavailable", "groups reference unknown shots", {
      details: { missingShotIds: [...new Set(missingGroupShots)] },
    });
  }
  const missingGroupAnchors = checkMissing(
    plan.groups.flatMap((group) => group.anchorIds),
    anchorIds,
  );
  if (missingGroupAnchors.length > 0) {
    return productionError("reference_unavailable", "groups reference unknown anchors", {
      details: { missingAnchorIds: [...new Set(missingGroupAnchors)] },
    });
  }
  const missingDeliverableShots = checkMissing(
    plan.deliverables.flatMap((deliverable) => deliverable.requiredShotIds),
    shotIds,
  );
  if (missingDeliverableShots.length > 0) {
    return productionError("reference_unavailable", "deliverables reference unknown shots", {
      details: { missingShotIds: [...new Set(missingDeliverableShots)] },
    });
  }
  if (plan.scenario === "ad_series") {
    const missingFacts = checkMissing(
      plan.story.scenes.flatMap((scene) => scene.factIds),
      factIds,
    );
    if (missingFacts.length > 0) {
      return productionError("reference_unavailable", "product scenes reference unknown facts", {
        details: { missingFactIds: [...new Set(missingFacts)] },
      });
    }
  }

  return productionOk(plan);
}

// ---------------------------------------------------------------------------
// PlanSlice and MaterialManifest — these types are defined in
// productionServices.ts and productionMedia.ts respectively (not re-exported
// from here to avoid circular dependencies — productionServices and
// productionMedia both import from creativePlan.ts).
//
// PlanSlice: a narrative-unit slice that references part of a plan for a single
//   generation operation. Defined in productionServices.ts.
// MaterialManifest: a manifest of materials (images/video/audio/text) with
//   semantic roles and content hashes. Defined in productionMedia.ts.
//
// Backward compatibility: new "视听创作方案" plans use PlanSlice as the unit of
//   work for operation graph nodes. Old "shooting_plan" documents remain readable
//   via the base CreativePlan schema (shots/groups/deliverables).
//
// Consumers should import PlanSlice/MaterialManifest from @markartland/shared
// or directly from their source modules.
// ---------------------------------------------------------------------------

/** Validate a patch document itself (shape + non-empty ops). CAS/applicability
 * checks against a concrete plan belong to the command layer (D). */
export function validatePlanPatch(input: unknown): ProductionResult<PlanPatch> {
  const parsed = PlanPatchSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues as ZodIssueLike[];
    return productionError(classifyPlanIssues(issues), "plan patch schema validation failed", {
      details: {
        issues: issues.slice(0, 20).map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      },
    });
  }
  return productionOk(parsed.data);
}
