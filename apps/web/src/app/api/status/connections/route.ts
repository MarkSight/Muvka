import { currentUserId } from "@/lib/server/auth";
import { type ConnectionModelKind, providerForModelRef } from "@/lib/server/connectionStatus";
import { serverContext } from "@/lib/server/context";
import { defaultModelRefForKind, defaultModelRefForOwner } from "@/lib/server/defaultModels";
import { cachedConnectionSnapshot } from "@/lib/server/healthCache";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { visibleProviderDefinitions } from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import type { ConnectionStatus } from "@markartland/providers";
import type { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * Sidebar connection indicators: for each model kind report the status of
 * the enabled provider serving that kind (local servers get a live ping).
 * Scoped to the signed-in user's own tier (personal → system fallback), so
 * the indicator never reflects another user's connection. A system-tier
 * fallback whose stored connection test FAILED counts as unconfigured (null →
 * gray): it is neither the user's own connection nor a working one.
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { db } = serverContext();
  // Password inputs are stored as `secret://provider/<configId>/<key>` refs in
  // provider_configs and only resolved by the vault on the way out. The probe
  // actually sends the credential, so it MUST hydrate first — otherwise the
  // literal ref string is sent as the bearer token, every probe 401s, and a
  // perfectly working connection is reported as "disconnected" (red light).
  // The stored test verdict is captured before it's stripped below: it is the
  // only evidence a remote-vendor transport (never probed live) carries about
  // whether its credential ever worked.
  const tieredConfigs = enabledProviderConfigsForOwner(db, userId);
  const originByProvider = new Map(
    tieredConfigs.map((entry) => [
      entry.config.providerId,
      { tier: entry.tier, storedTestOk: entry.config.lastTestOk ?? null },
    ]),
  );
  const configs = tieredConfigs.map((entry) => {
    const config = hydrateProviderConfig(entry.config);
    return { ...config, lastTestAt: null, lastTestOk: null };
  });
  // The indicator must reflect the connection the call will actually use, so
  // definitions are resolved for this user (D-005) — a personal video
  // connection shows its own status instead of the official one's.
  const definitions = visibleProviderDefinitions(db, userId);

  const projectId = new URL(req.url).searchParams.get("projectId");
  const kinds: ModelKind[] = ["text", "image", "video", "tts"];
  const result: Record<string, ConnectionStatus | null> = {};

  for (const kind of kinds) {
    // The default binding is global regardless of project (2026-08-20 范围收
    // 缩) — a caller with no project (creation home) still gets the REAL
    // default, not an arbitrary "first enabled provider" guess.
    const modelRef = projectId
      ? defaultModelRefForKind(db, projectId, kind)
      : defaultModelRefForOwner(db, userId, kind);
    const provider = providerForModelRef(
      kind as ConnectionModelKind,
      modelRef,
      configs,
      definitions,
    );
    if (!provider) {
      result[kind] = null;
      continue;
    }
    // A system-tier row reached here is an OFFICIAL FALLBACK the user never
    // configured — the panel's personal scope shows nothing for this kind. If
    // that fallback's stored connection test FAILED, it is not a usable
    // connection from the user's point of view: report 未配置 (gray light)
    // rather than amber "unverified", which would present a connection the
    // user can neither see nor fix as if it merely awaited verification. The
    // 官方 admin tab keeps showing the failed verdict itself.
    const origin = originByProvider.get(provider.config.providerId);
    if (origin?.tier === "system" && origin.storedTestOk === false) {
      result[kind] = null;
      continue;
    }
    result[kind] = cachedConnectionSnapshot(provider.def, {
      ...provider.config,
      lastTestAt: null,
      lastTestOk: null,
    });
  }

  return NextResponse.json({ connections: result });
}
