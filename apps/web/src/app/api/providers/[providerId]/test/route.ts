import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { hydrateProviderConfig, providerInputValuesFingerprint } from "@/lib/server/secrets";
import { providerConfigs } from "@markartland/db";
import { BUILTIN_PROVIDERS, checkConnection, storedTestOkForState } from "@markartland/providers";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/** Connection test button in Model Connections (system tier only). */
export async function POST(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;
  const { providerId } = await ctx.params;

  const def = BUILTIN_PROVIDERS.find((p) => p.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const { db } = serverContext();
  const config = configRowForScope(db, providerId, null);
  if (!config) return NextResponse.json({ error: "not_configured" }, { status: 400 });

  // The probe runs against this saved snapshot; if the values change while it
  // is in flight the verdict below is stale and must not be persisted.
  const testedFingerprint = providerInputValuesFingerprint(config.inputValues);
  const status = await checkConnection(
    def,
    { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null },
    providerPolicyFetch,
  );
  const current = configRowForScope(db, providerId, null);
  if (current && providerInputValuesFingerprint(current.inputValues) === testedFingerprint) {
    db.update(providerConfigs)
      .set({ lastTestAt: now(), lastTestOk: storedTestOkForState(status.state) })
      .where(eq(providerConfigs.id, current.id))
      .run();
  }
  return NextResponse.json({ status });
}
