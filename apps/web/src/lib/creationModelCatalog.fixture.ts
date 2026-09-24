import { COMFYUI_LOCAL_GENERATION_PROFILES } from "@markartland/providers";
import { projectGenerationCapabilityForUi } from "@markartland/shared";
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
  return sortCatalog(
    COMFYUI_LOCAL_GENERATION_PROFILES.map((profile) => {
      const capability = projectGenerationCapabilityForUi(profile);
      const family = creationModelFamilyFor(capability);
      return {
        capability,
        familyId: family.id,
        deployment: family.deployment,
        availability,
        rank: family.rank,
        recommended: family.recommended,
        tierNotes: family.tierNotes,
      };
    }),
  );
}
