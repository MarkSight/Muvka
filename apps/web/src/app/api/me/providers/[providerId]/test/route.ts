import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { hydrateProviderConfig, providerInputValuesFingerprint } from "@/lib/server/secrets";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS, checkConnection, storedTestOkForState } from "@markartland/providers";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Connection test button for the signed-in user's own connection. */
export async function POST(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;

  const def = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const { db } = serverContext();
  const config = configRowForScope(db, providerId, userId);
  if (!config) return NextResponse.json({ error: "not_configured" }, { status: 400 });

  // The probe runs against this saved snapshot; if the values change while it
  // is in flight the verdict below is stale and must not be persisted.
  const testedFingerprint = providerInputValuesFingerprint(config.inputValues);
  const status = await checkConnection(
    def,
    { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null },
    providerPolicyFetch,
  );
  const current = configRowForScope(db, providerId, userId);
  if (current && providerInputValuesFingerprint(current.inputValues) === testedFingerprint) {
    db.update(providerConfigs)
      .set({ lastTestAt: now(), lastTestOk: storedTestOkForState(status.state) })
      .where(eq(providerConfigs.id, current.id))
      .run();
  }
  return NextResponse.json({ status });
}
