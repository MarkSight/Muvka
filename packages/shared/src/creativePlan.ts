import { z } from "zod";

/** The wire format is versioned independently from a plan's edit revision. */
export const CREATIVE_PLAN_FORMAT = "creative_plan_v1" as const;
export const CREATIVE_PLAN_SCHEMA_VERSION = 1 as const;
export const CREATIVE_PLAN_VERSION = 1 as const;

const NonEmptyIdSchema = z.string().trim().min(1);
const NonNegativeIntSchema = z.number().int().nonnegative();
const PositiveIntSchema = z.number().int().positive();
const FiniteNumberSchema = z.number().finite();

export const CreativePlanScenarioSchema = z.enum([
  "comic_drama",
  "game_promo",
  "ad_series",
]);
export type CreativePlanScenario = z.infer<typeof CreativePlanScenarioSchema>;

export const CreativePlanSourceKindSchema = z.enum(["idea", "novel", "mixed"]);
export type CreativePlanSourceKind = z.infer<typeof CreativePlanSourceKindSchema>;

const SourceBaseSchema = z.object({
  /** `kind` is the canonical discriminant. `type` is accepted for imported fixtures. */
  kind: CreativePlanSourceKindSchema,
  type: CreativePlanSourceKindSchema.optional(),
  referenceIds: z.array(NonEmptyIdSchema).default([]),
});

export const IdeaSourceSchema = SourceBaseSchema.extend({
  kind: z.literal("idea"),
  type: z.literal("idea").optional(),
  idea: z.string().trim().min(1).optional(),
}).strict();
export type IdeaSource = z.infer<typeof IdeaSourceSchema>;

export const NovelSourceSchema = SourceBaseSchema.extend({
  kind: z.literal("novel"),
  type: z.literal("novel").optional(),
  novelId: NonEmptyIdSchema,
  excerptIds: z.array(NonEmptyIdSchema).default([]),
}).strict();
export type NovelSource = z.infer<typeof NovelSourceSchema>;

export const MixedSourceSchema = SourceBaseSchema.extend({
  kind: z.literal("mixed"),
  type: z.literal("mixed").optional(),
  novelId: NonEmptyIdSchema,
  idea: z.string().trim().min(1).optional(),
  excerptIds: z.array(NonEmptyIdSchema).default([]),
}).strict();
export type MixedSource = z.infer<typeof MixedSourceSchema>;

export const CreativePlanSourceSchema = z
  .discriminatedUnion("kind", [IdeaSourceSchema, NovelSourceSchema, MixedSourceSchema])
  .superRefine((source, ctx) => {
    if (source.kind === "idea" && source.type === "novel") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["type"], message: "source_kind_mismatch" });
    }
    if (source.kind === "novel" && source.type === "idea") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["type"], message: "source_kind_mismatch" });
    }
    if (source.kind === "mixed" && source.type === "idea") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["type"], message: "source_kind_mismatch" });
    }
  });
export type CreativePlanSource = z.infer<typeof CreativePlanSourceSchema>;

export const BriefConstraintSchema = z
  .object({
    id: NonEmptyIdSchema,
    value: z.union([
      z.string().trim().min(1),
      FiniteNumberSchema,
      z.boolean(),
      z.array(z.unknown()).min(1),
    ]),
    required: z.boolean().default(true),
  })
  .strict();
export type BriefConstraint = z.infer<typeof BriefConstraintSchema>;

export const CreativePlanBriefSchema = z
  .object({
    idea: z.string().trim().min(1),
    source: CreativePlanSourceSchema,
    goal: z.string().trim().min(1),
    contentLocale: z.string().trim().min(1),
    audience: z.string().trim().min(1).optional(),
    scope: z.string().trim().min(1).optional(),
    constraints: z.array(BriefConstraintSchema).default([]),
    openQuestions: z.array(z.string().trim().min(1)).default([]),
  })
  .strict();
export type CreativePlanBrief = z.infer<typeof CreativePlanBriefSchema>;

export const FactStatusSchema = z.enum([
  "provided",
  "verified",
  "creative_setting",
  "inferred",
  "unknown",
]);
export type FactStatus = z.infer<typeof FactStatusSchema>;

const FactSourceSchema = z.union([
  NonEmptyIdSchema,
  z
    .object({
      kind: NonEmptyIdSchema,
      referenceId: NonEmptyIdSchema.optional(),
    })
    .strict(),
]);

export const FactSchema = z
  .object({
    id: NonEmptyIdSchema,
    value: z.union([
      z.string().trim().min(1),
      FiniteNumberSchema,
      z.boolean(),
      z.record(z.unknown()),
      z.array(z.unknown()).min(1),
    ]),
    source: FactSourceSchema,
    status: FactStatusSchema,
  })
  .strict();
export type Fact = z.infer<typeof FactSchema>;

export const AnchorRoleSchema = z.enum(["identity", "style", "scene", "voice"]);
export type AnchorRole = z.infer<typeof AnchorRoleSchema>;

/** A plan carries identity only; the media body remains owned by the asset store. */
export const AnchorRefSchema = z
  .object({
    id: NonEmptyIdSchema,
    role: AnchorRoleSchema,
    assetId: NonEmptyIdSchema.optional(),
    candidateId: NonEmptyIdSchema.optional(),
    revision: PositiveIntSchema,
    contentHash: NonEmptyIdSchema,
    immutable: z.array(NonEmptyIdSchema).default([]),
    mutable: z.array(NonEmptyIdSchema).default([]),
  })
  .strict()
  .superRefine((anchor, ctx) => {
    const referenceCount = Number(anchor.assetId !== undefined) + Number(anchor.candidateId !== undefined);
    if (referenceCount !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["assetId"],
        message: "anchor_must_reference_one_asset_or_candidate",
      });
    }
  });
export type AnchorRef = z.infer<typeof AnchorRefSchema>;

export const RationalFrameRateSchema = z
  .object({
    numerator: PositiveIntSchema,
    denominator: PositiveIntSchema,
  })
  .strict();
export type RationalFrameRate = z.infer<typeof RationalFrameRateSchema>;

export const FrameRangeSchema = z
  .object({
    startFrame: NonNegativeIntSchema,
    endFrame: NonNegativeIntSchema,
    fps: RationalFrameRateSchema,
  })
  .strict()
  .refine(({ startFrame, endFrame }) => endFrame >= startFrame, {
    path: ["endFrame"],
    message: "frame_range_must_be_non_decreasing",
  });
export type FrameRange = z.infer<typeof FrameRangeSchema>;

export const TimeIntentSchema = z
  .object({
    startMs: NonNegativeIntSchema.optional(),
    endMs: NonNegativeIntSchema.optional(),
    durationMs: PositiveIntSchema.optional(),
    fps: RationalFrameRateSchema.optional(),
    startFrame: NonNegativeIntSchema.optional(),
    endFrame: NonNegativeIntSchema.optional(),
  })
  .strict()
  .superRefine((time, ctx) => {
    if (time.startMs !== undefined && time.endMs !== undefined && time.endMs <= time.startMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endMs"],
        message: "time_range_must_be_positive",
      });
    }

    const frameFields = [time.fps, time.startFrame, time.endFrame];
    const hasFrameField = frameFields.some((field) => field !== undefined);
    if (hasFrameField && frameFields.some((field) => field === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["fps"],
        message: "frame_range_requires_fps_and_bounds",
      });
    }
    if (
      time.startFrame !== undefined &&
      time.endFrame !== undefined &&
      time.endFrame < time.startFrame
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endFrame"],
        message: "frame_range_must_be_non_decreasing",
      });
    }
    if (
      time.startMs === undefined &&
      time.endMs === undefined &&
      time.durationMs === undefined &&
      !hasFrameField
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: "time_intent_required",
      });
    }
  });
export type TimeIntent = z.infer<typeof TimeIntentSchema>;

export const TimelineItemSchema = z
  .object({
    id: NonEmptyIdSchema,
    shotId: NonEmptyIdSchema,
    startMs: NonNegativeIntSchema,
    endMs: NonNegativeIntSchema,
    frameRange: FrameRangeSchema.optional(),
  })
  .strict()
  .refine(({ startMs, endMs }) => endMs > startMs, {
    path: ["endMs"],
    message: "timeline_range_must_be_positive",
  });
export type TimelineItem = z.infer<typeof TimelineItemSchema>;

export const ShotSchema = z
  .object({
    id: NonEmptyIdSchema,
    sceneId: NonEmptyIdSchema,
    objective: z.string().trim().min(1),
    action: z.string().trim().min(1),
    dialogueIds: z.array(NonEmptyIdSchema).default([]),
    before: z.array(NonEmptyIdSchema).default([]),
    after: z.array(NonEmptyIdSchema).default([]),
    timeIntent: TimeIntentSchema,
  })
  .strict();
export type Shot = z.infer<typeof ShotSchema>;

export const GenerationGroupSchema = z
  .object({
    id: NonEmptyIdSchema,
    shotIds: z.array(NonEmptyIdSchema).min(1),
    modeRequirements: z.array(NonEmptyIdSchema).default([]),
    targetDurationMs: PositiveIntSchema,
  })
  .strict();
export type GenerationGroup = z.infer<typeof GenerationGroupSchema>;

export const DeliverableAudioSchema = z
  .object({
    required: z.boolean().default(false),
    trackIds: z.array(NonEmptyIdSchema).default([]),
  })
  .strict();

export const DeliverableSpecSchema = z
  .object({
    id: NonEmptyIdSchema,
    episode: PositiveIntSchema.optional(),
    variant: NonEmptyIdSchema,
    order: NonNegativeIntSchema,
    requiredShotIds: z.array(NonEmptyIdSchema).default([]),
    requiredLayerIds: z.array(NonEmptyIdSchema).default([]),
    audio: DeliverableAudioSchema.default({}),
    target: z
      .object({
        width: PositiveIntSchema.optional(),
        height: PositiveIntSchema.optional(),
        contentLocale: z.string().trim().min(1).optional(),
      })
      .strict()
      .default({}),
    optional: z.boolean().default(false),
  })
  .strict();
export type DeliverableSpec = z.infer<typeof DeliverableSpecSchema>;

const StoryCommonSchema = {
  title: z.string().trim().min(1).optional(),
  premise: z.string().trim().min(1).optional(),
  scenes: z.array(z.union([NonEmptyIdSchema, z.record(z.unknown()).and(z.object({ id: NonEmptyIdSchema }))])).default([]),
};

export const ComicStorySchema = z
  .object({
    kind: z.literal("comic_drama"),
    ...StoryCommonSchema,
    dialogueIds: z.array(NonEmptyIdSchema).default([]),
  })
  .strict();
export type ComicStory = z.infer<typeof ComicStorySchema>;

export const GamePromoStorySchema = z
  .object({
    kind: z.literal("game_promo"),
    ...StoryCommonSchema,
    sellingPointIds: z.array(NonEmptyIdSchema).default([]),
    evidenceIds: z.array(NonEmptyIdSchema).default([]),
  })
  .strict();
export type GamePromoStory = z.infer<typeof GamePromoStorySchema>;

export const ProductPromoStorySchema = z
  .object({
    kind: z.literal("ad_series"),
    ...StoryCommonSchema,
    productId: NonEmptyIdSchema.optional(),
    sellingPointIds: z.array(NonEmptyIdSchema).default([]),
    cta: z.string().trim().min(1).optional(),
  })
  .strict();
export type ProductPromoStory = z.infer<typeof ProductPromoStorySchema>;

const CreativePlanCommonSchema = z.object({
  format: z.literal(CREATIVE_PLAN_FORMAT),
  schemaVersion: z.literal(CREATIVE_PLAN_SCHEMA_VERSION),
  /** Semantic plan revision, independent from the CAS `revision`. */
  planVersion: z.literal(CREATIVE_PLAN_VERSION),
  projectId: NonEmptyIdSchema,
  planId: NonEmptyIdSchema,
  revision: NonNegativeIntSchema,
  brief: CreativePlanBriefSchema,
  facts: z.array(FactSchema).default([]),
  anchors: z.array(AnchorRefSchema).default([]),
  shots: z.array(ShotSchema).default([]),
  groups: z.array(GenerationGroupSchema).default([]),
  deliverables: z.array(DeliverableSpecSchema).default([]),
  timeline: z.array(TimelineItemSchema).default([]),
});

const ComicCreativePlanSchema = CreativePlanCommonSchema.extend({
  scenario: z.literal("comic_drama"),
  story: ComicStorySchema,
}).strict();

const GamePromoCreativePlanSchema = CreativePlanCommonSchema.extend({
  scenario: z.literal("game_promo"),
  story: GamePromoStorySchema,
}).strict();

const ProductPromoCreativePlanSchema = CreativePlanCommonSchema.extend({
  scenario: z.literal("ad_series"),
  story: ProductPromoStorySchema,
}).strict();

export const CreativePlanSchema = z.discriminatedUnion("scenario", [
  ComicCreativePlanSchema,
  GamePromoCreativePlanSchema,
  ProductPromoCreativePlanSchema,
]);
export type CreativePlan = z.infer<typeof CreativePlanSchema>;

export const PlanPatchOperationSchema = z
  .object({
    op: z.enum(["add", "replace", "remove"]),
    path: z.string().trim().regex(/^\/(?:[^/~]|~[01])+(?:\/(?:[^/~]|~[01])+)*$/),
    value: z.unknown().optional(),
  })
  .strict()
  .superRefine((operation, ctx) => {
    if (operation.op !== "remove" && operation.value === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "patch_value_required" });
    }
    if (operation.op === "remove" && operation.value !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: "remove_patch_cannot_carry_value" });
    }
  });
export type PlanPatchOperation = z.infer<typeof PlanPatchOperationSchema>;

export const PlanPatchSchema = z
  .object({
    patchId: NonEmptyIdSchema,
    planId: NonEmptyIdSchema,
    baseRevision: NonNegativeIntSchema,
    operations: z.array(PlanPatchOperationSchema).min(1),
  })
  .strict();
export type PlanPatch = z.infer<typeof PlanPatchSchema>;

export type CreativePlanErrorCode =
  | "invalid_input"
  | "out_of_range"
  | "reference_unavailable"
  | "unsupported_version"
  | "invalid_unit";

export type CreativePlanResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: CreativePlanErrorCode;
      recoverable: boolean;
      details: { issues: Array<{ path: string[]; message: string }> };
    };

function errorCodeForIssues(input: unknown, issues: z.ZodIssue[]): CreativePlanErrorCode {
  const paths = issues.map((issue) => issue.path.join("."));
  if (
    paths.some((path) =>
      ["durationMs", "startMs", "endMs", "targetDurationMs", "startFrame", "endFrame"].some(
        (field) => path.endsWith(field),
      ),
    )
  ) {
    return "out_of_range";
  }
  if (paths.some((path) => path.includes("fps") || path.includes("frame"))) {
    return "invalid_unit";
  }
  if (paths.some((path) => path.includes("anchor") || path.includes("shotId"))) {
    return "reference_unavailable";
  }
  if (
    typeof input === "object" &&
    input !== null &&
    ("format" in input || "schemaVersion" in input || "planVersion" in input) &&
    issues.some((issue) => ["format", "schemaVersion", "planVersion"].includes(String(issue.path[0])))
  ) {
    return "unsupported_version";
  }
  return "invalid_input";
}

function duplicateIds(values: Array<{ id: string }>): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value.id)) duplicates.add(value.id);
    seen.add(value.id);
  }
  return [...duplicates];
}

function crossReferenceIssues(plan: CreativePlan): Array<{ path: string[]; message: string }> {
  const issues: Array<{ path: string[]; message: string }> = [];
  const shotIds = new Set(plan.shots.map((shot) => shot.id));
  const groupIds = new Set(plan.groups.map((group) => group.id));

  for (const [index, group] of plan.groups.entries()) {
    for (const shotId of group.shotIds) {
      if (!shotIds.has(shotId)) {
        issues.push({ path: ["groups", String(index), "shotIds"], message: `unknown_shot:${shotId}` });
      }
    }
  }
  for (const [index, item] of plan.timeline.entries()) {
    if (!shotIds.has(item.shotId)) {
      issues.push({ path: ["timeline", String(index), "shotId"], message: `unknown_shot:${item.shotId}` });
    }
  }
  for (const [index, deliverable] of plan.deliverables.entries()) {
    for (const shotId of deliverable.requiredShotIds) {
      if (!shotIds.has(shotId)) {
        issues.push({
          path: ["deliverables", String(index), "requiredShotIds"],
          message: `unknown_shot:${shotId}`,
        });
      }
    }
    for (const trackId of deliverable.audio.trackIds) {
      if (!groupIds.has(trackId) && !shotIds.has(trackId)) {
        issues.push({
          path: ["deliverables", String(index), "audio", "trackIds"],
          message: `unknown_track:${trackId}`,
        });
      }
    }
  }

  for (const [collection, values] of [
    ["facts", plan.facts],
    ["anchors", plan.anchors],
    ["shots", plan.shots],
    ["groups", plan.groups],
    ["deliverables", plan.deliverables],
    ["timeline", plan.timeline],
  ] as const) {
    for (const id of duplicateIds(values)) {
      issues.push({ path: [collection], message: `duplicate_id:${id}` });
    }
  }
  return issues;
}

/**
 * Validate an external plan at the shared boundary. The function is pure and
 * never truncates, normalizes, writes state, or performs network/DB access.
 */
export function validateCreativePlan(input: unknown): CreativePlanResult<CreativePlan> {
  const parsed = CreativePlanSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: errorCodeForIssues(input, parsed.error.issues),
      recoverable: true,
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map(String),
          message: issue.message,
        })),
      },
    };
  }

  const issues = crossReferenceIssues(parsed.data);
  if (issues.length > 0) {
    return {
      ok: false,
      code: "reference_unavailable",
      recoverable: true,
      details: { issues },
    };
  }
  return { ok: true, value: parsed.data };
}
