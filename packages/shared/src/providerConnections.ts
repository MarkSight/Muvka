import { z } from "zod";
import { ModelKind, VideoPromptFormat } from "./enums.js";
import {
  type Endpoints,
  type ModelDef,
  PROVIDER_INPUT_VALUE_MAX_LENGTH,
  type ProviderDef,
  ProviderDefSchema,
  TransportKind,
  providerClearKeysSchema,
  providerInputValuesSchema,
} from "./provider.js";

/**
 * D-002 / D-008 shared contract for classified API connections (2026-09-21
 * API 连接分类与个人供应商设计).
 *
 * This module is the SINGLE owner of three things the form and the server must
 * agree on byte-for-byte, so neither side can drift into a second opinion:
 *
 *  1. the stable connection categories (`text/image/video/tts`) and their
 *     display keys,
 *  2. which transport protocols a category may legally use (a "custom
 *     interface" means a custom definition over an EXISTING protocol — never
 *     arbitrary vendor APIs),
 *  3. the create/update form DTO shape, its length ceilings and the stable
 *     error codes the routes return.
 *
 * Categories are derived from DECLARED model capabilities and the transport
 * matrix — never guessed from a vendor name, and never from whether a
 * connection test happened to succeed (D-002).
 */

/** The four stable connection categories. Same values as `ModelKind`. */
export const ConnectionKind = z.enum(["text", "image", "video", "tts"]);
export type ConnectionKind = z.infer<typeof ConnectionKind>;

/** Every valid connection category, in display order. */
export const CONNECTION_KINDS = ["text", "image", "video", "tts"] as const;

/** Server-generated prefix for personal definition ids (D-006). */
export const PERSONAL_PROVIDER_ID_PREFIX = "personal_";

/**
 * Guard for an id that came from a URL path. Personal provider ids are
 * server-minted from a URL-safe alphabet, so anything with characters outside
 * it cannot name a row we created — rejecting it here keeps junk out of
 * database lookups and keeps "another user's id" and "nonsense id" answering
 * identically (404).
 *
 * The alphabet is deliberately wider than `newId`'s hex output: it must accept
 * any id this codebase could have stored, and a too-narrow guard would make a
 * real connection invisible to its own owner.
 */
export function isPersonalProviderId(providerId: string): boolean {
  return /^personal_[A-Za-z0-9_-]+$/.test(providerId);
}

/**
 * Transport protocols each category may declare. Mirrors the transport
 * implementations that actually exist in `@markartland/providers`; a category
 * absent here has no legal transport and is rejected.
 *
 * `comfyui` appears under both image and video on purpose: one ComfyUI
 * connection serves both categories and shares one credential set (D-002).
 */
export const CONNECTION_TRANSPORTS_BY_KIND: Record<ConnectionKind, readonly TransportKind[]> = {
  text: ["openai_compatible", "anthropic", "minimax"],
  image: ["openai_image", "generic_async_job", "comfyui"],
  video: [
    "generic_async_job",
    "comfyui",
    "seedance_ark",
    "minimax_video",
    "vidu_video",
    "dashscope_video",
  ],
  tts: ["generic_tts"],
};

/** What a provider definition may offer for one category. */
export function transportsForKinds(kinds: readonly ConnectionKind[]): TransportKind[] {
  const out = new Set<TransportKind>();
  for (const kind of kinds)
    for (const transport of CONNECTION_TRANSPORTS_BY_KIND[kind]) out.add(transport);
  return [...out];
}

/** True when `transport` is a legal protocol for `kind`. */
export function transportAllowsKind(transport: TransportKind, kind: ConnectionKind): boolean {
  return CONNECTION_TRANSPORTS_BY_KIND[kind].includes(transport);
}

/**
 * The categories a definition actually OFFERS, derived from its declared
 * models plus its provider-level transport. Per-model transports override the
 * provider-level one, so a multimodal provider (text on one API, video on
 * another) still reports exactly the categories it can serve.
 */
export function connectionKindsForDefinition(def: {
  transport: TransportKind;
  models: readonly { kind: ConnectionKind; transport?: TransportKind }[];
}): ConnectionKind[] {
  const out = new Set<ConnectionKind>();
  for (const model of def.models) {
    const effective = model.transport ?? def.transport;
    if (transportAllowsKind(effective, model.kind)) out.add(model.kind);
  }
  return CONNECTION_KINDS.filter((kind) => out.has(kind));
}

/** Categories a definition offers that also have at least one declared model. */
export function definitionOffersKind(
  def: {
    transport: TransportKind;
    models: readonly { kind: ConnectionKind; transport?: TransportKind }[];
  },
  kind: ConnectionKind,
): boolean {
  return connectionKindsForDefinition(def).includes(kind);
}

/* ── D-008 value domains ───────────────────────────────────────────────── */

/** Name/description ceilings shared by the form and the server-side schema. */
export const CONNECTION_NAME_MIN_LENGTH = 1;
export const CONNECTION_NAME_MAX_LENGTH = 80;
export const CONNECTION_DESCRIPTION_MAX_LENGTH = 500;
export const CONNECTION_MODEL_NAME_MAX_LENGTH = 200;
export const CONNECTION_MAX_MODELS = 200;
/** Bound on a single definition id or model reference. */
export const CONNECTION_PROVIDER_ID_MAX_LENGTH = 128;

/** Stable error codes returned by the connection routes (D-008). */
export const CONNECTION_ERROR_CODES = [
  "unauthorized",
  "invalid_input",
  "unsupported_transport_kind",
  "unsupported_definition_version",
  "unknown_provider",
  "provider_in_use",
  "revision_conflict",
  "request_conflict",
  "missing_required_inputs",
  "not_configured",
  "invalid_kind",
  "provider_response_invalid",
] as const;
export type ConnectionErrorCode = (typeof CONNECTION_ERROR_CODES)[number];

/**
 * Control characters are rejected in model ids: they survive JSON transport
 * but corrupt every downstream log line, provider URL and ComfyUI node name.
 * Built from code points so the source stays free of literal control bytes.
 */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function trimmedLengthBetween(value: string, min: number, max: number): boolean {
  const length = value.trim().length;
  return length >= min && length <= max;
}

/** Display name: trimmed, 1–80 characters (D-008). */
export const ConnectionDisplayNameSchema = z
  .string()
  .refine(
    (value) => trimmedLengthBetween(value, CONNECTION_NAME_MIN_LENGTH, CONNECTION_NAME_MAX_LENGTH),
    {
      message: `Name must be ${CONNECTION_NAME_MIN_LENGTH}-${CONNECTION_NAME_MAX_LENGTH} characters`,
    },
  );

/** Free-form description, capped at 500 characters. */
export const ConnectionDescriptionSchema = z
  .string()
  .max(CONNECTION_DESCRIPTION_MAX_LENGTH)
  .default("");

/** Non-empty, deduplicated, in stable display order. */
export const ConnectionCapabilitiesSchema = z
  .array(ConnectionKind)
  .min(1)
  .superRefine((kinds, ctx) => {
    if (new Set(kinds).size !== kinds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Capabilities must be unique" });
    }
  })
  .transform((kinds) => CONNECTION_KINDS.filter((kind) => kinds.includes(kind)));

/** A user-registered model identifier. */
export const ConnectionModelNameSchema = z
  .string()
  .refine(
    (value) =>
      trimmedLengthBetween(value, 1, CONNECTION_MODEL_NAME_MAX_LENGTH) &&
      !hasControlCharacter(value),
    {
      message: `Model id must be 1-${CONNECTION_MODEL_NAME_MAX_LENGTH} characters without control characters`,
    },
  );

/* ── D-008 form DTOs ───────────────────────────────────────────────────── */

/**
 * A model the user registered BY HAND because the endpoint exposes no
 * discovery API (D-003 step 3). Its capability must be one of the connection's
 * declared capabilities, and its protocol must be legal for that capability.
 */
export const ManualConnectionModelSchema = z
  .object({
    kind: ConnectionKind,
    modelName: ConnectionModelNameSchema,
    name: z.string().max(CONNECTION_MODEL_NAME_MAX_LENGTH).default(""),
    transport: TransportKind.optional(),
    /**
     * Only meaningful for video models. Every value here is a PROMPT RENDERING
     * dialect the local prompt builder already implements — choosing one never
     * grants new provider capability, so the default is simply the first
     * dialect. `promptGeneration.resolveModel` reads it to pick the right
     * prompt shape for a directly-called model.
     */
    promptFormat: VideoPromptFormat.optional(),
  })
  .strict();
export type ManualConnectionModel = z.infer<typeof ManualConnectionModelSchema>;

/**
 * The definition body of POST /api/me/providers (D-008). Strict: unknown keys
 * are rejected rather than silently dropped, so a client sending a Chinese
 * category label (or a smuggled credential) gets a 400 instead of a stored
 * surprise. Colors, prices and free-form protocol scripts have no place here.
 */
export const PersonalProviderDefinitionInputSchema = z
  .object({
    name: ConnectionDisplayNameSchema,
    description: ConnectionDescriptionSchema,
    /** Multi-select; a provider may serve several categories off one connection. */
    capabilities: ConnectionCapabilitiesSchema,
    /** The single provider-level protocol; per-model overrides stay optional. */
    transport: TransportKind,
    endpoints: z
      .object({
        submitPath: z.string().max(PROVIDER_INPUT_VALUE_MAX_LENGTH).default(""),
        pollPath: z.string().max(PROVIDER_INPUT_VALUE_MAX_LENGTH).default(""),
        authHeader: z.string().max(200).default("Authorization"),
        authPrefix: z.string().max(200).default("Bearer "),
      })
      .strict()
      .default({}),
    /** Extra inputs beyond the base URL / API key pair (advanced section). */
    inputs: z
      .array(
        z
          .object({
            key: z.string().min(1).max(64),
            label: z.string().min(1).max(CONNECTION_NAME_MAX_LENGTH),
            type: z.enum(["text", "password", "url"]),
            required: z.boolean().default(true),
            placeholder: z.string().max(CONNECTION_MODEL_NAME_MAX_LENGTH).default(""),
          })
          .strict(),
      )
      .max(16)
      .default([]),
    /** Zero models is allowed — an incomplete draft survives as a disabled connection. */
    models: z.array(ManualConnectionModelSchema).max(CONNECTION_MAX_MODELS).default([]),
    defaultConcurrency: z.number().int().positive().max(64).optional(),
    defaultRateLimitPerMin: z.number().int().nonnegative().max(100_000).optional(),
  })
  .strict();
export type PersonalProviderDefinitionInput = z.infer<typeof PersonalProviderDefinitionInputSchema>;

/**
 * Create body (D-008): `requestId` is a UUID retry key for the new-connection
 * form. The same requestId with the same body returns the original row; the
 * same requestId with a different body is a `request_conflict`. It is never
 * used as the provider id.
 */
export const CreatePersonalProviderBodySchema = z
  .object({
    requestId: z.string().uuid(),
    definition: PersonalProviderDefinitionInputSchema,
    inputValues: z.record(z.string()).default({}),
    enabled: z.boolean().default(false),
  })
  .strict();
export type CreatePersonalProviderBody = z.infer<typeof CreatePersonalProviderBodySchema>;

/**
 * Update body for a personal definition. `definition` carries the categories
 * inside it, so there is no separate top-level `capabilities` field to drift
 * out of sync with `definition.capabilities`. `expectedRevision` is optional
 * because a pure connection toggle (enable / clear a key) is not an edit of
 * the declaration — requiring a revision there would make a stale settings
 * page unable to even disable a connection. Any change to `definition` DOES
 * require it.
 */
export const UpdatePersonalProviderBodySchema = z
  .object({
    expectedRevision: z.number().int().positive().optional(),
    definition: PersonalProviderDefinitionInputSchema.optional(),
    enabled: z.boolean().optional(),
    inputValues: z.record(z.string()).optional(),
    clearKeys: z.array(z.string()).optional(),
    enabledModels: z.array(ConnectionModelNameSchema).max(CONNECTION_MAX_MODELS).optional(),
  })
  .strict();
export type UpdatePersonalProviderBody = z.infer<typeof UpdatePersonalProviderBodySchema>;

/* ── D-002 validation of a submitted definition ────────────────────────── */

export type DefinitionValidationError =
  | { code: "invalid_input"; message: string; path: string[] }
  | { code: "unsupported_transport_kind"; message: string; path: string[] };

function invalid(message: string, path: string[]): DefinitionValidationError {
  return { code: "invalid_input", message, path };
}

/**
 * True when a submitted credential value is really a URL. Users routinely paste
 * the vendor's Base URL into the API Key field — and every vendor then answers
 * the SAME opaque 401, so the settings card shows an un-actionable "credentials
 * rejected" while the key itself was never the problem. Catching it at the
 * boundary lets us name the actual mistake.
 *
 * Deliberately narrow: only a leading `http(s)://` counts. Real keys are
 * `sk-…`, `ark-…`, or an opaque token, never a scheme, so there is no
 * plausible credential this could reject by accident.
 */
export function looksLikeUrl(value: string): boolean {
  return /^\s*https?:\/\//i.test(value);
}

/**
 * True when a configured Base URL already CONTAINS the transport's submit
 * path. Transports append `endpoints.submitPath` to the base URL, so a user who
 * pastes the full generation endpoint
 * (`https://ark.cn-beijing.volces.com/api/v3/images/generations`) into a
 * `/images/generations` provider ends up requesting
 * `…/images/generations/images/generations` — a 404 that reads like a vendor
 * outage. The duplication is detected rather than silently normalized because
 * only the user knows whether the trailing segment was their intent.
 */
export function baseUrlAlreadyContainsPath(baseUrl: string, submitPath: string): boolean {
  const path = submitPath.trim();
  if (!path || path === "/") return false;
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
  const normalizedPath = path.replace(/\/+$/, "");
  return normalizedBase.toLowerCase().endsWith(normalizedPath.toLowerCase());
}

/**
 * Extract the origin + confirmed API base from a full endpoint URL, for the
 * advice shown when a user has pasted a complete generation path into the base
 * URL field: strip the known submit path back off so we can suggest the base
 * that would actually work.
 */
export function suggestBaseUrlFromFullEndpoint(baseUrl: string, submitPath: string): string | null {
  const path = submitPath.trim().replace(/\/+$/, "");
  if (!path || path === "/") return null;
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed.toLowerCase().endsWith(path.toLowerCase())) return null;
  return trimmed.slice(0, trimmed.length - path.length).replace(/\/+$/, "");
}

/**
 * Checks the pieces a plain Zod shape cannot express, and returns the
 * assembled connection inputs (base URL + API key first, then declared extra
 * inputs) for the caller to feed into `providerInputValuesSchema`.
 *
 * Rules enforced here (D-002 / D-008):
 *  - at least one capability, all unique;
 *  - the provider-level protocol must be able to serve AT LEAST ONE declared
 *    capability, and every declared capability must be reachable either
 *    through the provider-level protocol or through a per-model override;
 *  - every model's capability must be declared, and its protocol legal there;
 *  - a model id may not repeat within one connection.
 *
 * The provider-level rule is deliberately NOT "must serve every capability".
 * `ProviderDef` documents per-model transport overrides precisely so one
 * vendor can offer text on one API and video on another over a single
 * credential set — a legitimate multimodal connection (text over
 * `openai_compatible`, image/video over `generic_async_job`) would be refused
 * by the stricter form. What must hold instead is that no declared capability
 * is left UNSERVICEABLE, which is what the coverage check below enforces.
 */
export function validatePersonalProviderDefinition(
  input: PersonalProviderDefinitionInput,
): { ok: true; errors: [] } | { ok: false; errors: DefinitionValidationError[] } {
  const errors: DefinitionValidationError[] = [];
  const capabilities = input.capabilities;

  if (capabilities.length === 0) {
    errors.push(invalid("At least one capability is required", ["capabilities"]));
  }

  // A protocol that serves none of the declared capabilities is a
  // contradiction with no way to route anything.
  if (
    capabilities.length > 0 &&
    !capabilities.some((kind) => transportAllowsKind(input.transport, kind))
  ) {
    errors.push({
      code: "unsupported_transport_kind",
      message: `Transport ${input.transport} cannot serve any declared capability`,
      path: ["transport"],
    });
  }

  const declared = new Set(capabilities);
  const seenModels = new Set<string>();
  const reachable = new Set<ConnectionKind>();
  if (capabilities.some((kind) => transportAllowsKind(input.transport, kind))) {
    for (const kind of capabilities) {
      if (transportAllowsKind(input.transport, kind)) reachable.add(kind);
    }
  }

  input.models.forEach((model, index) => {
    if (!declared.has(model.kind)) {
      errors.push(
        invalid(`Model capability ${model.kind} is not among the declared capabilities`, [
          "models",
          String(index),
          "kind",
        ]),
      );
    }
    const effective = model.transport ?? input.transport;
    if (!transportAllowsKind(effective, model.kind)) {
      errors.push({
        code: "unsupported_transport_kind",
        message: `Transport ${effective} cannot serve ${model.kind}`,
        path: ["models", String(index), "transport"],
      });
    } else {
      reachable.add(model.kind);
    }
    const key = `${model.kind}:${model.modelName.trim()}`;
    if (seenModels.has(key)) {
      errors.push(
        invalid(`Duplicate model ${model.modelName} for ${model.kind}`, [
          "models",
          String(index),
          "modelName",
        ]),
      );
    }
    seenModels.add(key);
  });

  // Every declared capability must have SOME route, or the connection would
  // advertise a category it can never serve.
  for (const kind of capabilities) {
    if (reachable.has(kind)) continue;
    errors.push({
      code: "unsupported_transport_kind",
      message: `No model or provider protocol can serve the declared capability ${kind}`,
      path: ["models"],
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [] };
}

/**
 * The declared input keys of a personal definition. The base URL and the API
 * key always exist (they are the two fields every existing transport needs),
 * followed by whatever the advanced section declared. The API key is a
 * password input, so it flows through the existing `secrets.ts` sealing,
 * masking and explicit-clear machinery without a second credential path.
 */
export function personalProviderInputs(
  input: Pick<PersonalProviderDefinitionInput, "inputs">,
): ProviderDef["inputs"] {
  const declared: ProviderDef["inputs"] = [
    {
      key: "baseUrl",
      label: "Base URL",
      type: "url",
      required: true,
      placeholder: "",
      fixed: false,
    },
    {
      key: "apiKey",
      label: "API Key",
      type: "password",
      required: false,
      placeholder: "",
      fixed: false,
    },
  ];
  const taken = new Set(declared.map((entry) => entry.key));
  for (const extra of input.inputs) {
    if (taken.has(extra.key)) continue;
    taken.add(extra.key);
    // A personal definition always owns its inputs — `fixed` is never accepted
    // from a user submission.
    declared.push({ ...extra, fixed: false });
  }
  return declared;
}

/**
 * Build a full, schema-valid `ProviderDef` from a submitted definition. The id
 * is always server-generated with the `personal_` prefix, so a personal
 * definition can never shadow a built-in provider id (D-005).
 */
export function buildPersonalProviderDefinition(
  input: PersonalProviderDefinitionInput,
  id: string,
): ProviderDef {
  const models = input.models.map((model) => {
    const transport = model.transport ? { transport: model.transport } : {};
    const name = model.name.trim() || model.modelName.trim();
    const modelName = model.modelName.trim();
    // The schema fills every defaulted capability field; the raw literal below
    // only has to be structurally complete enough for `ProviderDefSchema`.
    switch (model.kind) {
      case "text":
        return { kind: "text", name, modelName, ...transport };
      case "image":
        return { kind: "image", name, modelName, ...transport };
      case "video":
        return {
          kind: "video",
          name,
          modelName,
          promptFormat: model.promptFormat ?? VideoPromptFormat.options[0],
          ...transport,
        };
      case "tts":
        return { kind: "tts", name, modelName, ...transport };
    }
  });
  return ProviderDefSchema.parse({
    id,
    version: "1.0",
    name: input.name.trim(),
    description: input.description.trim(),
    transport: input.transport,
    inputs: personalProviderInputs(input),
    endpoints: {
      baseUrl: "",
      submitPath: input.endpoints.submitPath,
      pollPath: input.endpoints.pollPath,
      authHeader: input.endpoints.authHeader,
      authPrefix: input.endpoints.authPrefix,
    },
    models,
    ...(input.defaultConcurrency === undefined
      ? {}
      : { defaultConcurrency: input.defaultConcurrency }),
    ...(input.defaultRateLimitPerMin === undefined
      ? {}
      : { defaultRateLimitPerMin: input.defaultRateLimitPerMin }),
  } as unknown as ProviderDef);
}

/** Profile used by `validatePersonalProviderInputValues` / clear-key checks. */
export interface PersonalProviderValidationProfile {
  inputs: ProviderDef["inputs"];
  models: readonly { kind: ConnectionKind; modelName: string }[];
}

/**
 * Validates submitted input values against the definition's declared keys,
 * with the base URL checked as a real HTTP(S) URL and the API key length
 * capped — identical to how built-in connections are validated.
 */
export function validatePersonalProviderInputValues(
  profile: PersonalProviderValidationProfile,
  values: Record<string, string>,
): { ok: true } | { ok: false; error: z.ZodError } {
  const parsed = providerInputValuesSchema(profile).safeParse(values);
  return parsed.success ? { ok: true } : { ok: false, error: parsed.error };
}

/** Validates an explicit clear-keys list against declared input keys. */
export function validatePersonalProviderClearKeys(
  profile: PersonalProviderValidationProfile,
  clearKeys: readonly string[],
): { ok: true } | { ok: false; error: z.ZodError } {
  const parsed = providerClearKeysSchema(profile).safeParse(clearKeys);
  return parsed.success ? { ok: true } : { ok: false, error: parsed.error };
}

/** A mistake in submitted input values that a field-level schema cannot name. */
export type ConnectionInputAdvice = {
  /** The input the advice is about (`baseUrl`, `apiKey`, …). */
  key: string;
  /** Machine-readable reason so the UI can pick an icon/copy variant. */
  reason: "api_key_is_url" | "base_url_repeats_submit_path";
  /** Plain-language, actionable message for the user. */
  message: string;
  /** A corrected value we can offer as a one-click fix, when we can derive one. */
  suggestion?: string;
};

/**
 * Catches the two input mistakes that produce a MISLEADING failure — a vendor
 * 401/404 that looks like the provider is down but is really a mis-filled
 * field. Returning advice (rather than rejecting outright) lets the settings
 * card explain the mistake and, where possible, offer the corrected value.
 *
 * These are warnings, not hard errors: a legitimate opaque credential could in
 * principle start with `http`, and a vendor could in principle serve its
 * generation route directly at a base URL with no path appended. Blocking the
 * save would make such a provider unconfigurable; naming the suspicion does not.
 */
export function auditConnectionInputValues(
  definition:
    | Pick<PersonalProviderDefinitionInput, "endpoints">
    | { endpoints: { submitPath: string } },
  values: Record<string, string>,
): ConnectionInputAdvice[] {
  const advice: ConnectionInputAdvice[] = [];

  const apiKey = values.apiKey?.trim();
  if (apiKey && looksLikeUrl(apiKey)) {
    advice.push({
      key: "apiKey",
      reason: "api_key_is_url",
      message:
        'This looks like a URL, not an API key. The API key field expects the credential the vendor issued (e.g. an `ark-…` or `sk-…` value), not the endpoint address — a URL here is why the provider answers "API key format is incorrect".',
    });
  }

  const baseUrl = values.baseUrl?.trim();
  const submitPath = definition.endpoints?.submitPath ?? "";
  if (baseUrl && baseUrlAlreadyContainsPath(baseUrl, submitPath)) {
    const suggestion = suggestBaseUrlFromFullEndpoint(baseUrl, submitPath);
    advice.push({
      key: "baseUrl",
      reason: "base_url_repeats_submit_path",
      message: `This already ends with the request path \`${submitPath}\`, which the connection appends again — requests would go to \`…${submitPath}${submitPath}\` and 404.`,
      ...(suggestion ? { suggestion } : {}),
    });
  }

  return advice;
}

/* ── D-002 duplicate model-name rule ───────────────────────────────────── */

export interface ExistingPersonalModelRef {
  providerId: string;
  kind: ConnectionKind;
  modelName: string;
}

/**
 * D-002: "跨类别同名 `modelName` 的新自定义记录拒绝保存". Within ONE user's
 * personal definitions a model id may not be claimed by two different
 * connections for two different categories — a bare `modelName` reference
 * (the legacy `enabledModels` semantic) would otherwise become ambiguous. The
 * same connection offering one id under two categories is allowed: it is
 * explicitly routed by provider id + kind.
 *
 * Built-in definitions are deliberately out of scope: they belong to no user
 * and their ids are already unique per provider.
 */
export function conflictingPersonalModelRefs(
  candidate: { providerId: string; models: readonly { kind: ConnectionKind; modelName: string }[] },
  existing: readonly ExistingPersonalModelRef[],
): ExistingPersonalModelRef[] {
  const out: ExistingPersonalModelRef[] = [];
  for (const model of candidate.models) {
    const modelName = model.modelName.trim();
    for (const row of existing) {
      if (row.providerId === candidate.providerId) continue;
      if (row.modelName !== modelName) continue;
      if (row.kind === model.kind) continue;
      out.push(row);
    }
  }
  return out;
}

/* ── endpoints helper ──────────────────────────────────────────────────── */

/** Endpoint overrides a personal definition may set on top of its transport. */
export type PersonalEndpointOverrides = Pick<
  Endpoints,
  "submitPath" | "pollPath" | "authHeader" | "authPrefix"
>;

/** `ModelKind` and `ConnectionKind` are the same stable value domain. */
export function connectionKindToModelKind(kind: ConnectionKind): ModelKind {
  return ModelKind.parse(kind);
}

/** Default per-model capability profile used when a draft adds a model by hand. */
export const CONNECTION_DRAFT_ENABLED_MODELS_LIMIT = CONNECTION_MAX_MODELS;
