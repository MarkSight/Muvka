import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig, providerInputValuesFingerprint } from "@/lib/server/secrets";
import { providerConfigs } from "@markartland/db";
import { checkConnection, storedTestOkForState } from "@markartland/providers";
import { now } from "@markartland/shared";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * Connection test button for the signed-in user's own connection — built-in
 * or personal.
 *
 * The probe runs against the SAVED version only: the UI must prompt "save
 * first" when there are unsaved edits, because a verdict rendered against
 * unsaved values would validate a connection that does not exist yet. The
 * verdict is also bound to the credential fingerprint, so a save that races
 * the in-flight probe discards the stale result instead of persisting it.
 */
export async function POST(_req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const { providerId } = await ctx.params;

  const { db } = serverContext();
  const def = findVisibleProviderDefinition(db, userId, providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const config = configRowForScope(db, providerId, userId);
  if (!config) return NextResponse.json({ error: "not_configured" }, { status: 400 });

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
