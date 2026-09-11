import { z } from "zod";
import { ModelKind, VideoPromptFormat } from "./enums.js";
import { DEFAULT_RESOLUTION } from "./projectOptions.js";

/**
 * The adaptation contract: a fully DECLARATIVE description of what one provider
 * model (or ComfyUI workflow) consumes as input and emits as output. There is
 * no vendor-supplied executable code — the engine (@markartland/providers
 * `project`) reads these documents and maps the user's material onto them.
 *
 * This is the impedance-matcher between "what our system has" (a rich,
 * role-tagged superset of material) and "what an API needs" (a narrow, specific
 * contract). One tested projector replaces N hand-written per-vendor adapters.
 */

/**
 * Semantic role of a single piece of input material. Roles carry INTENT
 * (this image is the first frame vs. an identity reference vs. a style ref),
 * which a media-kind-only tag (image/audio/video) would lose.
 */
export const SlotRole = z.enum([
  // image + video visual inputs
  "first_frame",
  "last_frame",
  "identity_ref",
  "style_ref",
  "motion_video",
  // audio inputs
  "audio_follow", // a pre-made clip the model must conform to (lipsync/timing)
  "audio_reference", // a reference audio track for native audio output (H3/Seedance)
  "sfx_text", // described sound, folded into the prompt by the model
  // text-to-speech inputs
  "voice_text", // the words to speak
  "voice_id", // which declared voice to use
]);
export type SlotRole = z.infer<typeof SlotRole>;

/** How a slot's value(s) are written into the outgoing payload. */
export const SlotEncoding = z.enum([
  "url",
  "url_array",
  "string",
  "base64",
  "base64_array",
  "number",
]);
export type SlotEncoding = z.infer<typeof SlotEncoding>;

/**
 * One input the API accepts. `field` is where it goes in the payload — a flat
 * key ("reference_images") for HTTP APIs, or a dotted node path
 * ("30.inputs.images") for a ComfyUI workflow graph. Same projector, both.
 */
export const ContractSlotSchema = z.object({
  role: SlotRole,
  required: z.boolean().default(false),
  /** cardinality THIS api accepts for this role */
  min: z.number().int().nonnegative().default(0),
  max: z.number().int().positive().default(1),
  field: z.string(),
  as: SlotEncoding.default("url"),
  /**
   * When the api REQUIRES this role but the user has no material for it, can the
   * engine synthesize it with an upstream prep step (e.g. generate a first
   * frame)? If false, a missing required slot makes the whole target unusable.
   */
  prepFillable: z.boolean().default(false),
});
export type ContractSlot = z.infer<typeof ContractSlotSchema>;

/**
 * Paired duration↔resolution validity. These constraints are COUPLED, not
 * independent: a model may allow 1080p only at short durations. Each entry lists
 * the durations valid for its resolutions.
 */
export const DurationResolutionSchema = z.object({
  duration: z.array(z.number()).default([5]),
  resolution: z.array(z.string()).default([DEFAULT_RESOLUTION]),
});

/** Names of the always-present scalar fields in this api's payload. */
export const ScalarFieldsSchema = z
  .object({
    model: z.string().default("model"),
    prompt: z.string().default("prompt"),
    /** payload key for the negative/suppression prompt; empty = api has none. */
    negative: z.string().default(""),
    aspect: z.string().default("aspect_ratio"),
    duration: z.string().default("duration"),
    resolution: z.string().default("resolution"),
  })
  .default({});

export const InputContractSchema = z.object({
  kind: ModelKind,
  /** structured prompt shaping family; absent → prompt is passed through verbatim */
  promptFormat: VideoPromptFormat.nullable().default(null),
  slots: z.array(ContractSlotSchema).default([]),
  aspectRatios: z.array(z.string()).default([]),
  durationResolution: z.array(DurationResolutionSchema).default([]),
  /** tri-state: true = always on, false = unsupported, "optional" = follow request */
  audio: z.union([z.literal(true), z.literal(false), z.literal("optional")]).default(false),
  scalarFields: ScalarFieldsSchema,
});
export type InputContract = z.infer<typeof InputContractSchema>;

/**
 * Declarative response reader. Instead of inlining a path list in per-vendor
 * code, each provider DECLARES the candidate JSON paths; one tolerant extractor
 * walks them. Supports sync-or-async: a result path present on submit → done;
 * otherwise a task id → poll.
 */
export const OutputContractSchema = z.object({
  taskIdPaths: z.array(z.string()).default(["id", "task_id", "taskId", "data.id"]),
  statusPaths: z.array(z.string()).default(["status", "state", "data.status"]),
  doneValues: z.array(z.string()).default(["succeeded", "success", "completed", "done"]),
  failValues: z.array(z.string()).default(["failed", "error", "cancelled", "canceled", "expired"]),
  resultPaths: z
    .array(z.string())
    .default(["url", "result_url", "data.url", "output.url", "data.output.url"]),
  errorPaths: z.array(z.string()).default(["error.message", "message", "data.error.message"]),
});
export type OutputContract = z.infer<typeof OutputContractSchema>;

/**
 * A workflow/model's STYLE fitness, used to pick between targets that can all
 * structurally do the job. `strength` (0..1) is the quality prior within a
 * domain — the tie-breaker between two real-person-capable graphs.
 */
export const StyleCapabilitySchema = z.object({
  domain: z.string(),
  strength: z.number().min(0).max(1).default(0.5),
});
export type StyleCapability = z.infer<typeof StyleCapabilitySchema>;
