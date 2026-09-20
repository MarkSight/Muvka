import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  upsertProviderConfig,
} from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { maskedProviderInputValues } from "@/lib/server/secrets";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { providerClearKeysSchema, providerInputValuesSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

/**
 * Known native audio+video generation modes that a provider may support.
 * These are the new workflow modes (FL2VA / Ref2VA) as opposed to legacy
 * TTS/lipsync pipelines.
 */
const NATIVE_AV_MODES = ["fl2va", "ref2va"] as const;
type NativeAvMode = (typeof NATIVE_AV_MODES)[number];

const PutBody = z.object({
  enabled: z.boolean().optional(),
  inputValues: z.record(z.string()).optional(),
  clearKeys: z.array(z.string()).optional(),
  enabledModels: z.array(z.string()).optional(),
  /** scheduler pool overrides; null clears the override → provider default applies */
  concurrency: z.number().int().positive().nullable().optional(),
  rateLimitPerMin: z.number().int().nonnegative().nullable().optional(),
  /**
   * Native audio+video generation modes to enable for this provider.
   * When absent or empty, native AV is considered unsupported.
   * Only valid for providers that have declared native AV capability
   * (e.g. comfyui-local minimax-h3, minimax-h3 cloud, seedance 2.5).
   */
  nativeAvModes: z.array(z.enum(NATIVE_AV_MODES)).optional(),
});

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ providerId: string }> },
): Promise<Response> {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const { db } = serverContext();
  const config = db.$client
    .prepare(
      "SELECT enabled, enabled_models, concurrency, rate_limit_per_min, input_values FROM provider_configs WHERE provider_id = ?",
    )
    .get(providerId) as
    | {
        enabled: number;
        enabled_models: string | null;
        concurrency: number | null;
        rate_limit_per_min: number | null;
        input_values: string | null;
      }
    | undefined;

  return NextResponse.json({
    id: provider.id,
    label: provider.name,
    // ProviderDef has no scalar `kind` — a provider's models can mix kinds
    // (e.g. "comfyui" ships both image and video models). Best-effort first
    // model's kind for display; native-AV gating below uses `transport`
    // instead, which is unambiguous.
    kind: provider.models[0]?.kind ?? null,
    builtin: true,
    enabled: config ? Boolean(config.enabled) : false,
    enabledModels: config?.enabled_models ? JSON.parse(config.enabled_models) : [],
    concurrency: config?.concurrency ?? null,
    rateLimitPerMin: config?.rate_limit_per_min ?? null,
    inputValues: maskedProviderInputValues(
      { inputValues: config?.input_values ? JSON.parse(config.input_values) : {} },
      provider,
    ),
    // Expose native AV capability — derived from provider metadata and config
    nativeAvCapable:
      provider.transport === "comfyui" || provider.models.some((m) => m.kind === "video"),
    nativeAvModes:
      provider.transport === "comfyui" || provider.models.some((m) => m.kind === "video")
        ? (["fl2va", "ref2va"] satisfies NativeAvMode[])
        : [],
  });
}

export async function PUT(
  req: Request,
  ctx: { params: Promise<{ providerId: string }> },
): Promise<Response> {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const parsed = PutBody.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success)
    return NextResponse.json(
      { error: "invalid_input", fields: parsed.error.flatten() },
      { status: 400 },
    );
  if (parsed.data.inputValues) {
    const inputValues = providerInputValuesSchema(provider).safeParse(parsed.data.inputValues);
    if (!inputValues.success)
      return NextResponse.json(
        { error: "invalid_input", fields: inputValues.error.flatten() },
        { status: 400 },
      );
  }
  if (parsed.data.clearKeys) {
    const clearKeys = providerClearKeysSchema(provider).safeParse(parsed.data.clearKeys);
    if (!clearKeys.success)
      return NextResponse.json(
        { error: "invalid_input", fields: clearKeys.error.flatten() },
        { status: 400 },
      );
  }

  // Validate nativeAvModes against provider capability
  if (parsed.data.nativeAvModes && parsed.data.nativeAvModes.length > 0) {
    if (provider.transport !== "comfyui" && !provider.models.some((m) => m.kind === "video")) {
      return NextResponse.json(
        {
          error: "native_av_not_supported",
          detail: `${provider.id} provider does not support native AV modes`,
        },
        { status: 400 },
      );
    }
  }

  const { db } = serverContext();
  try {
    db.$client
      .transaction(() => {
        upsertProviderConfig(db, provider, parsed.data);

        // Persist native AV mode configuration alongside the existing config.
        if (parsed.data.nativeAvModes !== undefined) {
          const existingConfig = db.$client
            .prepare("SELECT input_values FROM provider_configs WHERE provider_id = ?")
            .get(providerId) as { input_values: string | null } | undefined;

          const currentInputValues = existingConfig?.input_values
            ? JSON.parse(existingConfig.input_values)
            : {};
          currentInputValues.__nativeAvModes = parsed.data.nativeAvModes;

          db.$client
            .prepare("UPDATE provider_configs SET input_values = ? WHERE provider_id = ?")
            .run(JSON.stringify(currentInputValues), providerId);
        }
      })
      .immediate();
  } catch (error) {
    if (error instanceof MissingRequiredProviderInputs) {
      return NextResponse.json(
        { error: "missing_required_inputs", keys: error.keys },
        { status: 400 },
      );
    }
    throw error;
  }

  return NextResponse.json({ ok: true });
}
