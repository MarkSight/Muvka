import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  DOUBAO_SEEDREAM_GENERATION_PROFILES,
} from "@markartland/providers";
import {
  type GenerationCapabilityProfile,
  projectGenerationCapabilityForUi,
} from "@markartland/shared";
import {
  type CreationModelAvailability,
  type CreationModelCatalogEntry,
  creationModelFamilyFor,
  sortCatalog,
} from "./creationModelCatalog";

/**
 * Test fixture: the catalog the server builds for this deployment's REAL
 * registry (local ComfyUI H3 I2V + Ref2VA + image), so composer/shell tests
 * exercise the same matrix production serves.
 */
export function localCatalogFixture(
  availability: CreationModelAvailability = "connected",
): CreationModelCatalogEntry[] {
  return catalogFixtureFor(COMFYUI_LOCAL_GENERATION_PROFILES, "ComfyUI", availability);
}

/**
 * Test fixture: the Ark Seedream cloud image families (20260926 extension) —
 * the other half of the real registry, for mixed-availability scenarios
 * (local disabled, cloud enabled and vice versa).
 */
export function seedreamCatalogFixture(
  availability: CreationModelAvailability = "connected",
): CreationModelCatalogEntry[] {
  return catalogFixtureFor(
    DOUBAO_SEEDREAM_GENERATION_PROFILES,
    "Doubao Image (Volcengine Ark)",
    availability,
  );
}

function catalogFixtureFor(
  profiles: readonly GenerationCapabilityProfile[],
  providerName: string,
  availability: CreationModelAvailability,
): CreationModelCatalogEntry[] {
  return sortCatalog(
    profiles.map((profile) => {
      const capability = projectGenerationCapabilityForUi(profile);
      const family = creationModelFamilyFor(capability, providerName);
      return {
        capability,
        familyId: family.id,
        familyLabel: family.label,
        familyProviderName: providerName,
        deployment: family.deployment,
        availability,
        rank: family.rank,
        recommended: family.recommended,
        tierNotes: family.tierNotes,
      };
    }),
  );
}
