/**
 * 创作首页的生成能力注册表：validate、submit 与模型目录共读的唯一能力清单。
 *
 * 数据通道：本模块 → 校验 API、提交 API、`/api/generations/catalog` 与首页 composer。
 * 边界：只提供 profile 与按用户的可用性判定，不做能力探测、不发请求。
 * 不变量：
 *   1. composer 只能提供注册表里有的组合，提交解析器不会遇到「界面给得出、后端不认」的情况。
 *   2. 注册表里的 provider 只有在本人有启用的连接行时才算可用，个人连接优先、系统连接兜底。
 */

import {
  type CreationModelCatalogEntry,
  creationModelFamilyFor,
  sortCatalog,
} from "@/lib/creationModelCatalog";
import { comfyWorkflowRowExists } from "@/lib/server/dataObjects/generationRequestCommands";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import { type MarkArtLandDb, comfyApiFiles } from "@markartland/db";
import {
  COMFYUI_LEGACY_GENERATION_PROFILES,
  COMFYUI_LOCAL_GENERATION_PROFILES,
  DOUBAO_SEEDREAM_GENERATION_PROFILES,
  type GenerationProviderAvailabilityInput,
  KLING_GENERATION_PROFILES,
  MINIMAX_GENERATION_PROFILES,
} from "@markartland/providers";
import {
  type GenerationCapabilityProfile,
  GenerationRecipeSchema,
  projectGenerationCapabilityForUi,
  resolutionShortEdge,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { eq } from "drizzle-orm";

/**
 * 云端 profile 的追加点，默认空数组。
 *
 * 厂商 profile 已经在 `@markartland/providers` 里，创作 worker 也有对应传输
 * （`workers.ts` 的 `CREATION_VIDEO_TRANSPORT_BY_PROVIDER`：hailuo-minimax → minimax_video、
 * seedance-volcengine → seedance_ark、vidu → vidu_video、wan-dashscope → dashscope_video、
 * kling → kling_video）。
 * 启用一个云 provider 就是在下面展开它的 profile；可用性按用户解析，目录标签与默认值在
 * `creationModelCatalog.ts`，composer 不用改。
 * 2026-09-24：把本地 MiniMax H3 的 ComfyUI 部署（Config A 的 I2V 与 Ref2VA 工作流）接进注册表。
 * 2026-10-06：本地图片与视频档都只留 studio 工作流——Config A 全系（文生图 + 文生/图生/多参考
 * 视频）的模型链依赖 `MiniMaxH3HybridLoader` 自定义节点，而该节点在 2026-10-05 studio 布局后
 * 已从 8191 网关所有后端移除，新提交必然 400 `missing_node_type`，已全部移入
 * {@link COMFYUI_LEGACY_GENERATION_PROFILES}（只服务冻结请求重试，见下）。
 */
const CREATION_CLOUD_PROFILE_EXTENSIONS: readonly GenerationCapabilityProfile[] = [
  ...DOUBAO_SEEDREAM_GENERATION_PROFILES,
  ...MINIMAX_GENERATION_PROFILES,
  ...KLING_GENERATION_PROFILES,
];

/**
 * 创作首页新任务的候选清单：composer 目录按它组装（`buildCreationModelCatalog`），
 * 用户在界面上能钉住的 profile 都在这里。已下线的旧画像不在此列。
 */
export const CREATION_NEW_TASK_PROFILE_REGISTRY: readonly GenerationCapabilityProfile[] = [
  ...COMFYUI_LOCAL_GENERATION_PROFILES,
  ...CREATION_CLOUD_PROFILE_EXTENSIONS,
];

/**
 * 创作首页实际生效的能力清单：新任务候选加上仅供冻结请求重试解析的旧画像。
 *
 * 2026-10-06：Config A 全系（文生图 + 文生/图生/多参考视频）工作流的 H3 自定义节点
 * `MiniMaxH3HybridLoader` 已不在 8191 网关任何后端上，它们不再作为新任务候选
 * （目录不提供、composer 钉不住），但已冻结的旧请求仍钉着
 * `comfyui-image:<workflowId>` 或 `comfyui-minimax-h3-configa-*:<workflowId>`——
 * derive/重试与历史一致性推导（`conformLegacyCreationOutput`）必须还能解析到原工作流，
 * 所以保留在完整注册表里。
 */
export const CREATION_GENERATION_PROFILE_REGISTRY: readonly GenerationCapabilityProfile[] = [
  ...CREATION_NEW_TASK_PROFILE_REGISTRY,
  ...COMFYUI_LEGACY_GENERATION_PROFILES,
];

/**
 * 真实可用性，按登录用户自己的连接层级解析（个人连接 → 系统兜底，与所有任务派发同一优先级，
 * 见 `docs/designs/2026-08-20-用户绑定LLM连接隔离.md`）。
 *
 * 注册表里的 provider 只有在本人确实有启用的 `provider_configs` 行时才算 connected，其余是
 * unavailable；不探测远端、不猜。
 */
export function resolveCreationAvailability(
  db: MarkArtLandDb,
  userId: string,
): GenerationProviderAvailabilityInput[] {
  const enabled = new Set(
    enabledProviderConfigsForOwner(db, userId).map((entry) => entry.config.providerId),
  );
  return [
    ...new Set(CREATION_GENERATION_PROFILE_REGISTRY.map((profile) => profile.providerId)),
  ].map((providerId) => ({
    providerId,
    state: enabled.has(providerId) ? ("connected" as const) : ("unavailable" as const),
  }));
}

/**
 * composer 的模型目录：新任务候选的 UI 投影，加模型族、部署徽标、按用户的可用性与各族推荐默认值。
 * 只读，不探测 provider。
 *
 * 20261005：连接已启用但 profile 钉住的 ComfyUI workflow 行已被删除时降为 `unavailable`——
 * 提交会在冻结绑定时被 `workflow_missing` 拒掉，目录不再把提交不了的模型摆成可选。
 * 20261006：只列新任务候选（`CREATION_NEW_TASK_PROFILE_REGISTRY`）——下线的旧画像
 * （Config A 全系，H3 混合加载节点已从网关移除）不再出现在模型菜单里；它们的冻结
 * 请求重试走完整注册表，与本目录无关。
 */
export function buildCreationModelCatalog(
  db: MarkArtLandDb,
  userId: string,
): CreationModelCatalogEntry[] {
  const availability = new Map(
    resolveCreationAvailability(db, userId).map((entry) => [entry.providerId, entry.state]),
  );
  return sortCatalog(
    CREATION_NEW_TASK_PROFILE_REGISTRY.map((profile) => {
      const capability = projectGenerationCapabilityForUi(profile);
      // A provider the user registered themselves is "visible" to them only;
      // an unknown id falls back to the raw id, never to a foreign name.
      const providerName =
        findVisibleProviderDefinition(db, userId, profile.providerId)?.name ?? profile.providerId;
      const family = creationModelFamilyFor(capability, providerName);
      const connected = availability.get(profile.providerId) ?? "unavailable";
      return {
        capability,
        familyId: family.id,
        familyLabel: family.label,
        familyProviderName: providerName,
        deployment: family.deployment,
        availability:
          connected === "connected" && !comfyWorkflowRowExists(db, profile.modelName)
            ? "unavailable"
            : connected,
        rank: family.rank,
        recommended: family.recommended,
        tierNotes: family.tierNotes,
      };
    }),
  );
}

/** 按短边像素距离找最近的档位；距离相同时保持传入顺序里的第一个。 */
function nearestTier(tiers: readonly string[], resolution: string): string | undefined {
  const target = resolutionShortEdge(resolution);
  return [...tiers].sort(
    (left, right) =>
      Math.abs(resolutionShortEdge(left) - target) - Math.abs(resolutionShortEdge(right) - target),
  )[0];
}

/**
 * 把冻结配方的输出规格挪到注册表当前的档位上，让历史在 profile 修正后仍可推导。
 *
 * 背景（2026-09-24）：本地 H3 标称 2K 实际按 768P 出片；本地图片的 `adaptive`/`1024x1024`
 * 实际按 9:16 × 720p 出片。修正规则：分辨率吸附到最近的已声明短边，不支持的画幅回落到 9:16
 * （沿用 legacy 编译的产物），不支持的时长取最近的合法值。
 * 只改输出规格，输入、提示词、模式与选定候选一律不动；在任一 profile 下已经合法的配方原样返回。
 */
export function conformLegacyCreationOutput(
  recipe: Record<string, unknown>,
): Record<string, unknown> {
  const parsed = GenerationRecipeSchema.safeParse(recipe);
  if (!parsed.success) return recipe;
  const draft = parsed.data;
  const modeCapabilities = CREATION_GENERATION_PROFILE_REGISTRY.filter(
    (profile) => profile.modality === draft.modality,
  ).flatMap((profile) => {
    const mode = profile.modes.find((entry) => entry.mode === draft.mode);
    return mode ? [{ profile, mode }] : [];
  });
  const first = modeCapabilities[0];
  if (!first) return recipe;
  // 只处理输出格式冲突；输出数量是新请求限制，旧配方按原样保留。
  const outputCodes = new Set([
    "aspect_unsupported",
    "resolution_unsupported",
    "duration_unsupported",
    "output_count_exceeded",
  ]);
  const legalSomewhere = modeCapabilities.some(({ profile }) =>
    validateGenerationRecipeCapability({ recipe: draft, profile }).every(
      (conflict) => !outputCodes.has(conflict.code),
    ),
  );
  if (legalSomewhere) return recipe;
  const { mode } = first;
  const aspects =
    mode.aspect.kind === "fixed" || mode.aspect.kind === "adaptive_or_fixed"
      ? mode.aspect.values
      : [];
  const current = draft.modality === "video" ? draft.output.video : draft.output.image;
  const aspectLegal =
    mode.aspect.kind === "adaptive" || mode.aspect.kind === "input_derived"
      ? current.aspect === "adaptive"
      : aspects.includes(current.aspect) ||
        (mode.aspect.kind === "adaptive_or_fixed" && current.aspect === "adaptive");
  const aspect = aspectLegal
    ? current.aspect
    : aspects.length === 0
      ? "adaptive"
      : aspects.includes("9:16")
        ? "9:16"
        : (aspects[0] ?? current.aspect);
  const tiers = mode.resolutionDurations.map((entry) => entry.resolution);
  const resolution = tiers.includes(current.resolution)
    ? current.resolution
    : (nearestTier(tiers, current.resolution) ?? current.resolution);
  if (draft.modality === "image") {
    return { ...draft, output: { image: { ...draft.output.image, aspect, resolution } } };
  }
  const durations =
    mode.resolutionDurations.find((entry) => entry.resolution === resolution)?.durationsSec ?? [];
  const wanted = draft.output.video.durationSec;
  const durationSec = durations.includes(wanted)
    ? wanted
    : ([...durations].sort((a, b) => Math.abs(a - wanted) - Math.abs(b - wanted))[0] ?? wanted);
  return {
    ...draft,
    output: { video: { ...draft.output.video, aspect, resolution, durationSec } },
  };
}
