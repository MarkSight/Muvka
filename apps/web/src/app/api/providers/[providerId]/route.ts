import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  upsertProviderConfig,
} from "@/lib/server/dataObjects/systemConfigCommands";
import { readJsonBodyOrNull } from "@/lib/server/requestSecurity";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { providerClearKeysSchema, providerInputValuesSchema } from "@markartland/shared";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  enabled: z.boolean().optional(),
  inputValues: z.record(z.string()).optional(),
  clearKeys: z.array(z.string()).optional(),
  enabledModels: z.array(z.string()).optional(),
  /** scheduler pool overrides; null clears the override → provider default applies */
  concurrency: z.number().int().positive().nullable().optional(),
  rateLimitPerMin: z.number().int().nonnegative().nullable().optional(),
});

export async function PUT(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  if (parsed.data.inputValues) {
    const inputValues = providerInputValuesSchema(provider).safeParse(parsed.data.inputValues);
    if (!inputValues.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }
  if (parsed.data.clearKeys) {
    const clearKeys = providerClearKeysSchema(provider).safeParse(parsed.data.clearKeys);
    if (!clearKeys.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }

  const { db } = serverContext();
  try {
    upsertProviderConfig(db, provider, parsed.data);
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
