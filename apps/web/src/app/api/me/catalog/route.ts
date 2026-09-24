import { currentUserId } from "@/lib/server/auth";
import { SERVICE_UNITS, commerceConfig, publicCommerceContract } from "@/lib/server/commerce";
import { serverContext } from "@/lib/server/context";
import { cachedModelDiscovery, modelDiscoveryCacheKey } from "@/lib/server/modelDiscoveryCache";
import { providerPolicyFetch } from "@/lib/server/outboundPolicy";
import {
  type ProviderConfigTier,
  enabledProviderConfigsForOwner,
} from "@/lib/server/providerConfigResolution";
import {
  findVisibleProviderDefinition,
  providerDefinitionRevisionToken,
} from "@/lib/server/providerDefinitions";
import { hydrateProviderConfig } from "@/lib/server/secrets";
import {
  type DiscoveredProviderModel,
  ModelDiscoveryError,
  discoverProviderModels,
} from "@markartland/providers";
import {
  type ModelKind,
  ModelKind as ModelKindSchema,
  type ProviderDef,
} from "@markartland/shared";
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
  /** A model the user registered by hand because the endpoint has no discovery API. */
  manual?: boolean;
}

/**
 * Safe public model catalog for the signed-in user (ModelPicker source):
 * models and prices only — provider credentials and input values never enter
 * this response (D-003/D-004). Discovery failures surface per provider
 * instead of silently degrading to static listings.
 *
 * Definitions are resolved per user (D-005), so a connection the user
 * registered themselves contributes its models to the selector exactly like a
 * built-in one. A model that was entered by hand is listed even when discovery
 * is unsupported, failed, or returned nothing — that is the whole point of
 * manual registration (D-003 step 3).
 */
export async function GET(req: Request) {
  const userId = await currentUserId();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const kindParam = new URL(req.url).searchParams.get("kind");
  let kinds: ModelKind[];
  if (kindParam) {
    const parsed = ModelKindSchema.safeParse(kindParam);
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
    const def = findVisibleProviderDefinition(db, userId, config.providerId);
    if (!def) continue;
    const hydrated = { ...hydrateProviderConfig(config), lastTestAt: null, lastTestOk: null };
    // null = no whitelist = every declared model is in service (the registry's
    // empty-list semantic).
    const whitelist = config.enabledModels.length > 0 ? new Set(config.enabledModels) : null;
    for (const kind of kinds) {
      // Only probe kinds the provider declares a capability for — a remote
      // /models listing has no modality metadata, so an undeclared kind would
      // mislabel foreign models.
      if (!def.models.some((model) => model.kind === kind)) continue;
      const manual = manualCatalogModels(def, config.enabledModels, kind, tier, tier === "user");
      if (manual.length > 0) models.push(...manual);
      try {
        const discovered = await cachedModelDiscovery(
          db,
          // The definition revision token keeps an edited definition off a
          // stale listing (D-007); the credential fingerprint inside
          // `modelDiscoveryCacheKey` already covers a key change.
          modelDiscoveryCacheKey(
            def,
            hydrated,
            kind,
            config.userId ?? "system",
            providerDefinitionRevisionToken(db, config.providerId, config.userId ?? null),
          ),
          () => discoverProviderModels(def, hydrated, kind, providerPolicyFetch),
        );
        // Registry agreement: a non-empty `enabledModels` whitelist is exactly
        // the set of models this connection serves (the same rule
        // `ProviderRegistry.enabledModels` applies before generation) — the
        // picker must not offer a model the per-model switch took out of
        // service. Discovery's static fallbacks never see the whitelist, so
        // the filter is applied to the listing here.
        const inService = (modelName: string) => whitelist === null || whitelist.has(modelName);
        const discoveredNames = new Set(
          discovered.filter((model) => inService(model.modelName)).map((model) => model.modelName),
        );
        models.push(
          ...discovered
            .filter(
              (model) =>
                inService(model.modelName) &&
                !manual.some((entry) => entry.modelName === model.modelName),
            )
            .map((model) => catalogModel(def, model, tier, tariffFor)),
        );
        // A remote listing that omits a hand-registered model must not hide it:
        // the user declared it explicitly, so it still appears.
        if (discoveredNames.size === 0 && manual.length > 0) {
          providerErrors.push({
            providerId: def.id,
            error: "discovery_empty",
            detail: "远端列表为空，已保留手动登记的模型",
          });
        }
      } catch (error) {
        if (error instanceof ModelDiscoveryError) {
          // A declared manual model is still selectable — discovery is an
          // auxiliary step and must never block generation (D-003).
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

/**
 * Models the user registered by hand on this connection. `enabledModels` keeps
 * its legacy bare-name semantics (no kind column), so a name is attributed to
 * the kind the definition actually declares it under — never guessed.
 *
 * `fallbackToDeclared` (user-tier connections) treats an EMPTY whitelist as
 * "every declared model is enabled" — the same semantic
 * `ProviderRegistry.enabledModels` serves generation with — so a
 * hand-registered model reaches the picker without the user having to touch
 * the per-model switches first. System-tier rows keep the strict reading: an
 * admin-managed catalog must not gain static entries shadowing priced remote
 * listings.
 */
function manualCatalogModels(
  def: ProviderDef,
  enabledModels: readonly string[],
  kind: ModelKind,
  tier: ProviderConfigTier,
  fallbackToDeclared = false,
): CatalogModel[] {
  const declaredModels = def.models.filter((model) => model.kind === kind);
  const listed =
    enabledModels.length > 0
      ? enabledModels
      : fallbackToDeclared
        ? declaredModels.map((model) => model.modelName)
        : [];
  if (listed.length === 0) return [];
  const declared = new Set(declaredModels.map((model) => model.modelName));
  const out: CatalogModel[] = [];
  for (const modelName of listed) {
    if (!declared.has(modelName)) continue;
    const model = declaredModels.find((candidate) => candidate.modelName === modelName);
    out.push({
      providerId: def.id,
      providerName: def.name,
      modelName,
      name: model?.name ?? modelName,
      kind,
      source: "static",
      tier,
      creditsPerUnit: null,
      unit: null,
      manual: true,
    });
  }
  return out;
}

function catalogModel(
  def: ProviderDef,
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
