import { requireSystemAdmin } from "@/lib/server/adminGuard";
import { serverContext } from "@/lib/server/context";
import {
  cachedModelDiscovery,
  discoveryFailureResponse,
  modelDiscoveryCacheKey,
} from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import { BUILTIN_PROVIDERS, discoverProviderModels } from "@markartland/providers";
import { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";

export async function GET(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const admin = await requireSystemAdmin();
  if (!admin.ok) return admin.response;

  const { providerId } = await ctx.params;
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const url = new URL(req.url);
  const kind = ModelKind.safeParse(url.searchParams.get("kind") ?? "text");
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const { db } = serverContext();
  const config = configRowForScope(db, providerId, null);
  const providerConfig = config
    ? { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null }
    : null;
  try {
    const models = await cachedModelDiscovery(
      db,
      modelDiscoveryCacheKey(def, providerConfig, kind.data, "system"),
      () => discoverProviderModels(def, providerConfig, kind.data, providerPolicyFetch),
      { forceRefresh },
    );
    return NextResponse.json({ models });
  } catch (error) {
    return discoveryFailureResponse(error);
  }
}
