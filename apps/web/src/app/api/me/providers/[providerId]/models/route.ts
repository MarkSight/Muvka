import { currentUserId } from "@/lib/server/auth";
import { serverContext } from "@/lib/server/context";
import {
  cachedModelDiscovery,
  discoveryFailureResponse,
  modelDiscoveryCacheKey,
} from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import { configRowForScope } from "@/lib/server/providerConfigResolution";
import {
  findVisibleProviderDefinition,
  providerDefinitionRevisionToken,
} from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import { discoverProviderModels } from "@markartland/providers";
import { ModelKind, transportAllowsKind } from "@markartland/shared";
import { NextResponse } from "next/server";

/**
 * Model discovery for one connection the signed-in user can see.
 *
 * Resolution goes through `providerDefinitions`, so a personal definition
 * discovers its models with its own base URL and key. A connection whose
 * declared protocol has no discovery endpoint still answers the stable
 * `discovery_not_supported` failure the UI turns into "add the model by hand"
 * — it must never look like an empty successful listing (D-003/D-008).
 */
export async function GET(req: Request, ctx: { params: Promise<{ providerId: string }> }) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { providerId } = await ctx.params;
  const { db } = serverContext();
  const def = findVisibleProviderDefinition(db, userId, providerId);
  if (!def) return NextResponse.json({ error: "unknown_provider" }, { status: 404 });

  const url = new URL(req.url);
  const kind = ModelKind.safeParse(url.searchParams.get("kind") ?? "text");
  if (!kind.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const config = configRowForScope(db, providerId, userId);
  const providerConfig = config
    ? { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null }
    : null;

  // A category this definition does not claim is an explicit error, not an
  // empty list: showing "no models" for the wrong category reads as success.
  if (!def.models.some((model) => model.kind === kind.data)) {
    return NextResponse.json(
      {
        error: "unsupported_kind",
        detail: `${def.id} declares no ${kind.data} model`,
        kind: kind.data,
      },
      { status: 400 },
    );
  }

  try {
    const models = await cachedModelDiscovery(
      db,
      // The revision token makes an edited definition land on a cold key, so a
      // stale listing is never attributed to the new model set (D-007).
      modelDiscoveryCacheKey(
        def,
        providerConfig,
        kind.data,
        userId,
        providerDefinitionRevisionToken(db, providerId, userId),
      ),
      () => discoverProviderModels(def, providerConfig, kind.data, providerPolicyFetch),
      { forceRefresh },
    );
    return NextResponse.json({
      models,
      // Declared capabilities are listed even when they have no model yet, so
      // the drawer can show "add a model" instead of an empty selector.
      offeredKinds: def.models
        .filter((model) => transportAllowsKind(model.transport ?? def.transport, model.kind))
        .map((model) => model.kind),
      revision: providerDefinitionRevisionToken(db, providerId, userId),
    });
  } catch (error) {
    return discoveryFailureResponse(error);
  }
}
