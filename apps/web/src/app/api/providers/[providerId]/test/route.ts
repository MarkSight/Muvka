import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS, checkConnection } from "@markartland/providers";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Connection test button in Model Connections. */
export async function POST(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;

  const def = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const { db } = serverContext();
  const config = db
    .select()
    .from(providerConfigs)
    .where(eq(providerConfigs.providerId, providerId))
    .get();
  if (!config) return NextResponse.json({ error: "not_configured" }, { status: 400 });

  const status = await checkConnection(def, { ...config, lastTestAt: null, lastTestOk: null });
  db.update(providerConfigs)
    .set({ lastTestAt: now(), lastTestOk: status.state === "connected" })
    .where(eq(providerConfigs.id, config.id))
    .run();
  return NextResponse.json({ status });
}
