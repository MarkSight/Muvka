import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { repairInvalidDefaultModelBindings } from "@/lib/server/defaultModels";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS } from "@markartland/providers";
import { newId, providerInputValuesSchema } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";

const Body = z.object({
  enabled: z.boolean().optional(),
  inputValues: z.record(z.string()).optional(),
  enabledModels: z.array(z.string()).optional(),
  /** scheduler pool overrides; null clears the override → provider default applies */
  concurrency: z.number().int().positive().nullable().optional(),
  rateLimitPerMin: z.number().int().nonnegative().nullable().optional(),
});

export async function PUT(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;
  const provider = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) {
    return NextResponse.json({ error: "unknown_provider" }, { status: 404 });
  }

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  if (parsed.data.inputValues) {
    const inputValues = providerInputValuesSchema(provider).safeParse(parsed.data.inputValues);
    if (!inputValues.success) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
  }

  const { db } = serverContext();
  const existing = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.providerId, providerId))
    .get();

  if (existing) {
    db.update(providerConfigs)
      .set({
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        ...(parsed.data.inputValues
          ? { inputValues: { ...existing.inputValues, ...parsed.data.inputValues } }
          : {}),
        ...(parsed.data.enabledModels ? { enabledModels: parsed.data.enabledModels } : {}),
        ...(parsed.data.concurrency !== undefined ? { concurrency: parsed.data.concurrency } : {}),
        ...(parsed.data.rateLimitPerMin !== undefined
          ? { rateLimitPerMin: parsed.data.rateLimitPerMin }
          : {}),
      })
      .where(eq(providerConfigs.id, existing.id))
      .run();
  } else {
    db.insert(providerConfigs)
      .values({
        id: newId("pcf"),
        providerId,
        enabled: parsed.data.enabled ?? false,
        inputValues: parsed.data.inputValues ?? {},
        enabledModels: parsed.data.enabledModels ?? [],
        concurrency: parsed.data.concurrency ?? null,
        rateLimitPerMin: parsed.data.rateLimitPerMin ?? null,
      })
      .run();
  }
  repairInvalidDefaultModelBindings(db);
  return NextResponse.json({ ok: true });
}
