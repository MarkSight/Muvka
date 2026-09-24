import { z } from "zod";
import { ModelKind, VideoPromptFormat } from "./enums.js";
import { DEFAULT_RESOLUTION } from "./projectOptions.js";

/** Unified host-side ceiling for text context and generated output. */
export const TEXT_GENERATION_TOKEN_LIMIT = 256 * 1024;

/** Host-enforced resource ceilings shared by routes, storage and provider adapters. */
export const MAX_AGENT_ATTACHMENTS = 8;
export const MAX_AGENT_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_REFERENCE_MEDIA_BYTES = 100 * 1024 * 1024;
export const MAX_GENERATED_MEDIA_BYTES = 512 * 1024 * 1024;

/**
 * Provider configs are fully declarative and validated against this closed
 * schema. There is no vendor-supplied executable code: the `transport` field
 * selects one of the built-in transport strategies implemented inside
 * @markartland/providers, which keeps third-party provider definitions from
 * ever executing arbitrary code.
 */

/** Closed set of transport strategies — the sandbox boundary. Per-vendor video
 * transports are first-party adapters (NOT user-supplied code) that match each
 * provider's exact request/response shape. */
export const TransportKind = z.enum([
  "openai_compatible",
  "anthropic",
  "minimax",
  "openai_image",
  "generic_async_job",
  "generic_tts",
  "comfyui",
  "seedance_ark",
  "minimax_video",
  "vidu_video",
  "dashscope_video",
]);
export type TransportKind = z.infer<typeof TransportKind>;

/** Declarative request mapping for a transport's HTTP calls. */
export const EndpointsSchema = z.object({
  baseUrl: z.string().default(""),
  submitPath: z.string().default(""),
  pollPath: z.string().default(""),
  authHeader: z.string().default("Authorization"),
  authPrefix: z.string().default("Bearer "),
});
export type Endpoints = z.infer<typeof EndpointsSchema>;

/**
 * A provider is the unit of configuration (one credential set), but each model
 * may speak a DIFFERENT modality with its own transport + endpoints — so a
 * single vendor can offer text, image, video, and TTS together. These optional
 * per-model overrides fall back to the provider-level transport/endpoints when
 * absent, so single-modality providers need not set them.
 */
const perModelTransport = {
  transport: TransportKind.optional(),
  endpoints: EndpointsSchema.partial().optional(),
};

export const TextModelDefSchema = z.object({
  kind: z.literal("text"),
  name: z.string(),
  modelName: z.string(),
  supportsThinking: z.boolean().default(false),
  contextWindow: z.number().int().positive().default(TEXT_GENERATION_TOKEN_LIMIT),
  maxOutputTokens: z.number().int().positive().default(TEXT_GENERATION_TOKEN_LIMIT),
  supportsPromptCache: z.boolean().default(false),
  supportsVision: z.boolean().default(false),
  supportsFileUpload: z.boolean().optional(),
  supportsSkillUpload: z.boolean().optional(),
  ...perModelTransport,
});

export const ImageModelDefSchema = z.object({
  kind: z.literal("image"),
  name: z.string(),
  modelName: z.string(),
  modes: z.array(z.enum(["text", "single_image", "multi_reference"])).default(["text"]),
  aspectRatios: z.array(z.string()).default(["1:1", "9:16", "16:9"]),
  supportsNegativePrompt: z.boolean().default(false),
  promptLanguage: z.enum(["auto", "en", "zh"]).default("auto"),
  referenceStrengthSupported: z.boolean().default(false),
  ...perModelTransport,
});

export const VideoModelDefSchema = z.object({
  kind: z.literal("video"),
  name: z.string(),
  modelName: z.string(),
  promptFormat: VideoPromptFormat,
  maxReferenceImages: z.number().int().nonnegative().default(0),
  supportsAudio: z.boolean().default(false),
  supportsLipsync: z.boolean().default(false),
  supportsMultiKeyframe: z.boolean().default(false),
  durations: z.array(z.number()).default([5]),
  resolutions: z.array(z.string()).default([DEFAULT_RESOLUTION]),
  aspectRatios: z.array(z.string()).default(["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"]),
  supportsNegativePrompt: z.boolean().default(false),
  promptLanguage: z.enum(["auto", "en", "zh"]).default("auto"),
  referenceStrengthSupported: z.boolean().default(false),
  ...perModelTransport,
});

export const TtsModelDefSchema = z.object({
  kind: z.literal("tts"),
  name: z.string(),
  modelName: z.string(),
  voices: z
    .array(
      z.object({
        title: z.string(),
        voiceId: z.string(),
        gender: z.string().default(""),
        ageHint: z.string().default(""),
        styleHint: z.string().default(""),
      }),
    )
    .default([]),
  ...perModelTransport,
});

export const ModelDefSchema = z.discriminatedUnion("kind", [
  TextModelDefSchema,
  ImageModelDefSchema,
  VideoModelDefSchema,
  TtsModelDefSchema,
]);
// The runtime schema supplies `supportsVision:false`; keeping the public
// declarative input type optional preserves existing provider definitions.
export type TextModelDef = Omit<z.infer<typeof TextModelDefSchema>, "supportsVision"> & {
  supportsVision?: boolean;
};
export type ModelDef =
  | TextModelDef
  | z.infer<typeof ImageModelDefSchema>
  | (Omit<z.infer<typeof VideoModelDefSchema>, "supportsLipsync" | "supportsMultiKeyframe"> & {
      supportsLipsync?: boolean;
      supportsMultiKeyframe?: boolean;
    })
  | z.infer<typeof TtsModelDefSchema>;

export const ProviderDefSchema = z.object({
  id: z.string(),
  version: z.string().default("1.0"),
  name: z.string(),
  description: z.string().default(""),
  transport: TransportKind,
  /** user-supplied connection inputs */
  inputs: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        type: z.enum(["text", "password", "url"]),
        required: z.boolean().default(true),
        placeholder: z.string().default(""),
        /**
         * The value is owned by the definition (the vendor's official
         * endpoint), not the user: the settings UI never renders the field and
         * `providerBaseUrl` resolves it from `endpoints.baseUrl` even when a
         * stale stored value exists.
         */
        fixed: z.boolean().default(false),
      }),
    )
    .default([]),
  /**
   * Provider-level default request mapping. Individual models may override
   * `endpoints` (and `transport`) when their modality lives on a different API.
   */
  endpoints: EndpointsSchema.default({}),
  models: z.array(ModelDefSchema).default([]),
  /**
   * Default execution-pool limits for the centralized scheduler. Local servers
   * (ComfyUI, LM Studio) default to 1 — serialize, never hammer one GPU; remote
   * APIs allow more parallelism. 0 rpm = unlimited rate. Users override both per
   * connection in Settings → Model Connections.
   */
  defaultConcurrency: z.number().int().positive().default(3),
  defaultRateLimitPerMin: z.number().int().nonnegative().default(0),
});
export type ProviderDef = Omit<z.infer<typeof ProviderDefSchema>, "models"> & {
  models: ModelDef[];
};

type ProviderInputDef = Pick<z.infer<typeof ProviderDefSchema>["inputs"][number], "key" | "type">;

/** Host-side ceiling for a single provider input value (API keys, URLs). */
export const PROVIDER_INPUT_VALUE_MAX_LENGTH = 4096;

function declaredProviderInputKeys(def: { inputs: ProviderInputDef[] }): Set<string> {
  return new Set(def.inputs.map((input) => input.key));
}

/**
 * Validates a provider-connection submission against the provider's declared
 * inputs: unknown keys are rejected (no smuggled fields), values are length
 * capped, and URL inputs must be http(s) without embedded credentials
 * (`user:pass@host`) or non-http schemes such as `javascript:`.
 */
export function providerInputValuesSchema(def: { inputs: ProviderInputDef[] }) {
  const declared = declaredProviderInputKeys(def);
  const urlKeys = new Set(
    def.inputs.filter((input) => input.type === "url").map((input) => input.key),
  );
  return z.record(z.string()).superRefine((values, ctx) => {
    for (const [key, value] of Object.entries(values)) {
      if (!declared.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Unknown input key",
        });
        continue;
      }
      if (value.length > PROVIDER_INPUT_VALUE_MAX_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Value too long",
        });
      }
    }
    for (const key of urlKeys) {
      const value = values[key];
      // An absent key or an empty string means "not provided" — the runtime
      // falls back to the definition's endpoint. Parsing "" as a URL would
      // otherwise reject every form submission that leaves the field blank.
      if (value === undefined || value === "") continue;
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Invalid URL",
        });
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "URL must use http or https",
        });
        continue;
      }
      if (url.username || url.password) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "URL must not embed credentials",
        });
      }
    }
  });
}

/** Explicit clear action for connection inputs; keys must be declared by the provider. */
export function providerClearKeysSchema(def: { inputs: ProviderInputDef[] }) {
  const declared = declaredProviderInputKeys(def);
  return z.array(z.string()).superRefine((keys, ctx) => {
    for (const key of keys) {
      if (!declared.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: "Unknown input key",
        });
      }
    }
  });
}

/** Per-user stored configuration of a provider (key values, enablement). */
export const ProviderConfigSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  enabled: z.boolean().default(false),
  inputValues: z.record(z.string()).default({}),
  /** which models the user enabled, keyed by modelName */
  enabledModels: z.array(z.string()).default([]),
  /** override of the provider's default pool concurrency; null = use the default */
  concurrency: z.number().int().positive().nullable().default(null),
  /** override of the provider's default requests/min (0 = unlimited); null = default */
  rateLimitPerMin: z.number().int().nonnegative().nullable().default(null),
  lastTestAt: z.number().nullable().default(null),
  lastTestOk: z.boolean().nullable().default(null),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

/** Binding of a capability slot to a concrete provider/model. */
export const ModelBindingSchema = z.object({
  id: z.string(),
  /** null = global default, otherwise project-scoped override */
  projectId: z.string().nullable().default(null),
  kind: ModelKind,
  /** capability slot, e.g. "script_writing", "storyboard_image", "main_agent" */
  slot: z.string(),
  providerId: z.string(),
  modelName: z.string(),
});
export type ModelBinding = z.infer<typeof ModelBindingSchema>;

/** A registered ComfyUI workflow API file (multiple files supported). */
export const ComfyApiFileSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  /** which model kind this workflow serves */
  kind: z.enum(["image", "video"]),
  /** raw API-format workflow JSON as exported from the workflow editor */
  json: z.string(),
  createdAt: z.number(),
});
export type ComfyApiFile = z.infer<typeof ComfyApiFileSchema>;

/**
 * Global agent orchestration settings (stored in the settings table).
 *
 * The agent's main text model is NOT configured here — it shares the
 * project/global text model (see Project settings → Model Services). Only the
 * subagent model is agent-specific, and it falls back to the main text model
 * when unset.
 */
export const AgentSettingsSchema = z.object({
  subagentModel: z.string().nullable().default(null),
  compressionThreshold: z.number().int().positive().default(80_000),
  keepRecent: z.number().int().positive().default(8),
  idleAfterMs: z.number().int().positive().default(90_000),
  maxToolRounds: z.number().int().positive().default(24),
});
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;
