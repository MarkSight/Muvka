import { z } from "zod";
import {
  InputContractSchema,
  OutputContractSchema,
  SlotRole,
  StyleCapabilitySchema,
} from "./contract.js";
import { GenerationModeSchema } from "./creativePlan.js";
import { ModelKind } from "./enums.js";

/**
 * The normalized generation request: a SUPERSET of role-tagged material the
 * system has gathered for one item. The engine projects this onto whichever
 * target contract it selects. Variety lives in which slots are filled — not in
 * different request shapes.
 *
 * End users never see this. They make simple choices (one reference image vs.
 * several; with voice or not); those choices become `request` ceilings here.
 */

/** One piece of input material, tagged with the role it plays. */
export const IntentMaterialSchema = z.object({
  role: SlotRole,
  /** a file path / url, or literal text (for voice_text / voice_id) */
  value: z.string(),
  /** optional human-facing label, e.g. a character name for an identity ref */
  label: z.string().optional(),
});
export type IntentMaterial = z.infer<typeof IntentMaterialSchema>;

/** The target art style the project/episode is going for. */
export const StyleTargetSchema = z.object({
  domain: z.string(),
  descriptors: z.array(z.string()).default([]),
});
export type StyleTarget = z.infer<typeof StyleTargetSchema>;

/**
 * The user's explicit choices, treated as CEILINGS the engine must not exceed.
 * If the user asked for a single reference image, the engine sends one image
 * even to a model that could read nine.
 */
export const IntentRequestSchema = z
  .object({
    /** per-role upper bound on how much material to actually use */
    maxByRole: z.record(z.number().int().nonnegative()).default({}),
    /** whether the user wants spoken voice at all */
    wantsVoice: z.boolean().default(false),
    /** whether the user/plan wants native audio output (from H3/Seedance etc.) */
    wantsNativeAudio: z.boolean().default(false),
  })
  .default({});
export type IntentRequest = z.infer<typeof IntentRequestSchema>;

export const GenerationIntentSchema = z.object({
  modality: ModelKind,
  /** the textual content / prompt for this item. `negative` is the suppression
   * prompt (the visual bible's negative template) for providers that accept one;
   * empty means none. */
  content: z
    .object({ text: z.string().default(""), negative: z.string().optional() })
    .default({ text: "" }),
  material: z.array(IntentMaterialSchema).default([]),
  request: IntentRequestSchema,
  aspect: z.string().nullable().default(null),
  durationSec: z.number().positive().nullable().default(null),
  resolution: z.string().nullable().default(null),
  styleTarget: StyleTargetSchema.nullable().default(null),
  // --- D-005 explicit execution parameters: the recipe compiler maps the
  // user's frozen controls onto provider inputs instead of dropping them.
  /** Frozen sampler seed for this request; null = the provider picks its own
   * (legacy direct intents). The submission owner generates and freezes one
   * when the user left it unspecified. */
  seed: z.number().int().min(0).max(4_294_967_295).nullable().default(null),
  /** Output frame-rate policy; null = provider default (legacy intents). */
  frameRatePolicy: z.enum(["provider_native", "24fps"]).nullable().default(null),
  // --- unified production chain (design §20): the same intent is the one
  // submission path for plan-driven requests. Null for legacy callers.
  /** Closed production mode for this request; null = legacy ad-hoc request. */
  mode: GenerationModeSchema.nullable().default(null),
  /** Plan this request serves; null = legacy ad-hoc request. */
  planRef: z
    .object({
      planId: z.string().min(1).max(128),
      revision: z.number().int().nonnegative(),
    })
    .strict()
    .nullable()
    .default(null),
  /** Generation group the request fulfils; null = legacy ad-hoc request. */
  groupId: z.string().min(1).max(128).nullable().default(null),
});
export type GenerationIntent = z.infer<typeof GenerationIntentSchema>;

/**
 * A selectable target: a provider model (or ComfyUI workflow) plus its
 * declarative contracts and fitness metadata. The ranker scores these; the
 * projector compiles the chosen one.
 */
export const GenerationCandidateSchema = z.object({
  /** opaque reference the executor resolves back to a provider/model/workflow */
  ref: z.object({
    providerId: z.string(),
    modelName: z.string().optional(),
    workflowId: z.string().optional(),
  }),
  kind: ModelKind,
  /** friendly name for the picker UI — never exposes payload internals */
  displayName: z.string().default(""),
  input: InputContractSchema,
  output: OutputContractSchema.default({}),
  styles: z.array(StyleCapabilitySchema).default([]),
  /** user pinned this target → strong preference */
  pinned: z.boolean().default(false),
  /** relative cost-per-unit hint (0 = free/local); used by cost-aware profiles */
  costHint: z.number().nonnegative().default(0),
});
export type GenerationCandidate = z.infer<typeof GenerationCandidateSchema>;
