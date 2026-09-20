import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  MissingRequiredProviderInputs,
  deleteProviderConfig,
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
});

/** Personal connections reuse the provider's built-in concurrency/rate defaults — no override fields here. */
export async function PUT(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const parsed = Body.safeParse(await readJsonBodyOrNull(req));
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

  const { db } = serverContext();
  try {
    upsertProviderConfig(db, provider, parsed.data, userId);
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

/** Idempotent: deleting an already-absent personal connection still succeeds. */
export async function DELETE(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const { db } = serverContext();
  deleteProviderConfig(db, providerId, userId);
  return new NextResponse(null, { status: 204 });
}
