import { currentUserId } from "@/lib/server/auth";
import { SERVICE_UNITS, commerceConfig, publicCommerceContract } from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { cachedModelDiscovery, modelDiscoveryCacheKey } from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import {
  type ProviderConfigTier,
  enabledProviderConfigsForOwner,
} from "@/lib/server/providerConfigResolution";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import {
  BUILTIN_PROVIDERS,
  type DiscoveredProviderModel,
  ModelDiscoveryError,
  discoverProviderModels,
} from "@markartland/providers";
import { ModelKind } from "@markartland/shared";
import { NextResponse } from "next/server";

interface CatalogModel {
  providerId: string;
  providerName: string;
  modelName: string;
  name: string;
  kind: ModelKind;
  source: "remote" | "static";
  tier: ProviderConfigTier;
  /** Platform credits per declared unit; null = personal connection or unpriced official model. */
  creditsPerUnit: number | null;
  unit: string | null;
}

/**
 * Safe public model catalog for the signed-in user (ModelPicker source):
 * models and prices only — provider credentials and input values never enter
 * this response (D-003/D-004). Discovery failures surface per provider
 * instead of silently degrading to static listings.
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const kindParam = new URL(req.url).searchParams.get("kind");
  let kinds: ModelKind[];
  if (kindParam) {
    const parsed = ModelKind.safeParse(kindParam);
    if (!parsed.success) return NextResponse.json({ error: "invalid_kind" }, { status: 400 });
    kinds = [parsed.data];
  } else {
    kinds = ["text", "image", "video", "tts"];
  }

  const { db } = serverContext();
  const commerce = commerceConfig(db);
  const tariffFor = (providerId: string, modelName: string, kind: string) =>
    commerce.tariffs.find(
      (row) => row.providerId === providerId && row.model === modelName && row.kind === kind,
    );

  const models: CatalogModel[] = [];
  const providerErrors: { providerId: string; error: string; detail: string }[] = [];

  for (const { config, tier } of enabledProviderConfigsForOwner(db, userId)) {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === config.providerId);
    if (!def) continue;
    const hydrated = { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null };
    for (const kind of kinds) {
      // Only probe kinds the provider declares a capability for — a remote
      // /models listing has no modality metadata, so an undeclared kind would
      // mislabel foreign models.
      if (!def.models.some((model) => model.kind === kind)) continue;
      try {
        const discovered = await cachedModelDiscovery(
          db,
          modelDiscoveryCacheKey(def, hydrated, kind, config.userId ?? "system"),
          () => discoverProviderModels(def, hydrated, kind, providerPolicyFetch),
        );
        models.push(...discovered.map((model) => catalogModel(def, model, tier, tariffFor)));
      } catch (error) {
        if (error instanceof ModelDiscoveryError) {
          providerErrors.push({ providerId: def.id, error: error.code, detail: error.detail });
        } else {
          throw error;
        }
      }
    }
  }

  // Versioned public contract: integration status for payments / server
  // config sync / official proxy (D-009) — status fields only.
  return NextResponse.json({ models, providerErrors, contract: publicCommerceContract() });
}

function catalogModel(
  def: (typeof BUILTIN_PROVIDERS)[number],
  model: DiscoveredProviderModel,
  tier: ProviderConfigTier,
  tariffFor: (
    providerId: string,
    modelName: string,
    kind: string,
  ) => { creditsPerUnit: number } | undefined,
): CatalogModel {
  const tariff = tier === "system" ? tariffFor(def.id, model.modelName, model.kind) : undefined;
  return {
    providerId: def.id,
    providerName: def.name,
    modelName: model.modelName,
    name: model.name,
    kind: model.kind,
    source: model.source,
    tier,
    creditsPerUnit: tariff ? tariff.creditsPerUnit : null,
    unit: tariff ? SERVICE_UNITS[model.kind] : null,
  };
}
