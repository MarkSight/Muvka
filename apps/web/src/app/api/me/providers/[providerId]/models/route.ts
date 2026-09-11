import { currentUserId } from "@/lib/server/auth";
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
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { providerId } = await ctx.params;
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const url = new URL(req.url);
  const kind = ModelKind.safeParse(url.searchParams.get("kind") ?? "text");
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const { db } = serverContext();
  const config = configRowForScope(db, providerId, userId);
  const providerConfig = config
    ? { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null }
    : null;
  try {
    const models = await cachedModelDiscovery(
      db,
      modelDiscoveryCacheKey(def, providerConfig, kind.data, userId),
      () => discoverProviderModels(def, providerConfig, kind.data, providerPolicyFetch),
      { forceRefresh },
    );
    return NextResponse.json({ models });
  } catch (error) {
    return discoveryFailureResponse(error);
  }
}
