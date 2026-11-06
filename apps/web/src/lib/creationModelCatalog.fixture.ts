import {
  COMFYUI_LOCAL_GENERATION_PROFILES,
  DOUBAO_SEEDREAM_GENERATION_PROFILES,
} from "@muvka/providers";
import { type GenerationCapabilityProfile, projectGenerationCapabilityForUi } from "@muvka/shared";
import {
  type CreationModelAvailability,
  type CreationModelCatalogEntry,
  creationModelFamilyFor,
  sortCatalog,
} from "./creationModelCatalog";

/**
 * 测试夹具：按本部署真实注册表（`COMFYUI_LOCAL_GENERATION_PROFILES` 的本地 H3 I2V/Ref2VA/T2V 与图片
 * 工作流）组装出服务端会给出的同一份目录，让 composer 与首页壳的测试跑在生产真正提供的矩阵上。
 *
 * 取值来源：profile 来自 `packages/providers/src/productionProfiles.ts`，族与排序经
 * `creationModelFamilyFor`/`sortCatalog`，与 `creationGenerationRegistry.ts` 组装目录时同一条路径；
 * 不是手写快照，provider 侧改 profile 这里自动跟上。
 */
export function localCatalogFixture(
  /** 覆盖整份目录的可用性，用来测「未连接」分支（`GenerationComposer.test.tsx` 传 `"unavailable"`）。 */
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
        parameters: Object.fromEntries(capability.modes.map(({ mode }) => [mode, []])),
      };
    }),
  );
}
