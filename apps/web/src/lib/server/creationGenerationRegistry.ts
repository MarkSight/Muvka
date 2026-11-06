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
import { resolveModelParameterSpecs } from "@/lib/server/modelParameterSpecs";
import { enabledProviderConfigsForOwner } from "@/lib/server/providerConfigResolution";
import { findVisibleProviderDefinition } from "@/lib/server/providerDefinitions";
import { visibleProviderDefinitionEntries } from "@/lib/server/providerDefinitions";
import { type MuvkaDb, comfyApiFiles } from "@muvka/db";
import {
  COMFYUI_LEGACY_GENERATION_PROFILES,
  COMFYUI_LOCAL_GENERATION_PROFILES,
  DOUBAO_SEEDREAM_GENERATION_PROFILES,
  type GenerationProviderAvailabilityInput,
  KLING_GENERATION_PROFILES,
  MINIMAX_GENERATION_PROFILES,
} from "@muvka/providers";
import {
  type GenerationCapabilityProfile,
  GenerationCapabilityProfileSchema,
  GenerationRecipeSchema,
  projectGenerationCapabilityForUi,
  resolutionShortEdge,
  validateGenerationRecipeCapability,
  visibleModelParameterSpecs,
} from "@muvka/shared";
import { eq } from "drizzle-orm";

/**
 * 云端 profile 的追加点，默认空数组。
 *
 * 厂商 profile 已经在 `@muvka/providers` 里，创作 worker 也有对应传输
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

/*
 * 20261007 已连接自定义模型进入创作目录（docs/designs/2026-10-07-已连接自定义模型进入创作目录.md）：
 * 用户自建的 `openai_image` 连接（如「火山agent」）在设置里已启用并测试通过，但静态注册表
 * 没有它们的 profile——目录看不见、提交也被拒。派发链路本身是通的
 * （`resolveJobProviderForOwner` 按可见定义解析 + `runOpenAiImageJob` 按模型声明发请求），
 * 这里按定义声明派生能力 profile，让目录 / 预检 / 提交共用同一份按用户的注册表。
 */

/** 派生 profile 的固定元数据：与 Seedream 内置档同一条同步 openai-images 形状的线上契约。 */
const DERIVED_OPENAI_IMAGE_PROFILE_VERSION = "2026-10-openai-image-derived-v1";
const DERIVED_OPENAI_IMAGE_CHANNEL = "openai_image";
const DERIVED_OPENAI_IMAGE_RESPONSE_CONTRACT = "openai_image_sync";
// endpoint 是能力元数据（UI 投影与冻结快照都剔除它），不落用户 baseUrl，用中性占位。
const DERIVED_OPENAI_IMAGE_ENDPOINT = "openai_image://submit";
// K 档梯只声明 1K/2K：固定画幅 + K 档由 workers 的 `imageSizeForAspect` 换算成显式像素对
// 发送（IMAGE_TIER_MAX_EDGE 契约）；4K 对任意 openai_image 兼容端点未核实，不声明（D-020）。
const DERIVED_OPENAI_IMAGE_TIERS = [
  { resolution: "1K", durationsSec: [1] },
  { resolution: "2K", durationsSec: [1] },
];
// multi_reference 的参考上限沿用该传输的既证契约（Ark /images/generations 对 Seedream 4.0+ 为 10）；
// 只有定义显式声明 multi_reference 模式才会走到这个上限。
const DERIVED_OPENAI_IMAGE_MAX_REFERENCES = 10;
// def.aspectRatios 里画幅形状的识别：K 档 token（"2K"）与像素对（"1024x1024"）不是画幅。
const ASPECT_RATIO_SHAPE_RE = /^\d+(?:\.\d+)?\s*:\s*\d+(?:\.\d+)?$/;

/** 图片定义的模式 → 配方模式的映射；新增 ImageModelDef 模式时这里必须同步，漏掉会编译失败。 */
const IMAGE_DEF_MODE_TO_RECIPE_MODE: Record<
  "text" | "single_image" | "multi_reference",
  "text" | "first" | "reference"
> = {
  text: "text",
  single_image: "first",
  multi_reference: "reference",
};

/** 派生档的单个模式能力：fixed 画幅 + K 档梯，音频 / 帧率 / 经济模式按图片通性给死值。 */
function derivedOpenAiImageMode(
  mode: "text" | "first" | "reference",
  aspectValues: readonly string[],
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "text"
      ? []
      : mode === "first"
        ? [{ role: "first_frame" as const, min: 0, max: 1 }]
        : [
            {
              role: "reference_image" as const,
              min: 1,
              max: DERIVED_OPENAI_IMAGE_MAX_REFERENCES,
            },
          ];
  return {
    mode,
    endpoint: DERIVED_OPENAI_IMAGE_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "reference" ? DERIVED_OPENAI_IMAGE_MAX_REFERENCES : 1,
    aspect: { kind: "fixed", values: [...aspectValues] },
    resolutionDurations: DERIVED_OPENAI_IMAGE_TIERS.map((tier) => ({ ...tier })),
    audioOutput: "none",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/**
 * 从当前用户可见且已启用的 provider 定义派生 `openai_image` 图片 profile（个人连接与内置定义
 * 同等对待）。口径：
 *   - **连接必须启用**（`enabledProviderConfigsForOwner` 命中）——派生即 connected；
 *   - **逐模型白名单**：`config.enabledModels` 非空时只派生白名单内的模型，与 `/api/me/catalog`
 *     的过滤同一口径；
 *   - **静态优先去重**：`(providerId, modelName)` 已在静态注册表的不重复派生，内置档核实过
 *     的梯子不被通用档遮蔽；
 *   - **能力按定义声明**：模式映射 def `modes`（个人定义默认只声明 `text`——设置表单不暴露
 *     图片能力字段，不把未核实的参考图能力标成已支持），画幅取 def `aspectRatios` 里画幅形状
 *     的值（无则回退 schema 默认三档），`fixed` 种类——adaptive 下派发会发裸 K token，对未核实
 *     端点不承诺。
 * 视频与 TTS 模型不派生：创作 worker 的厂商视频派发按 providerId 白名单路由，个人视频连接
 * 需另行设计（设计文档 §4 债务）。
 */
export function deriveOpenAiImageCreationProfiles(
  db: MuvkaDb,
  userId: string,
): GenerationCapabilityProfile[] {
  const enabledByProvider = new Map(
    enabledProviderConfigsForOwner(db, userId).map((entry) => [
      entry.config.providerId,
      entry.config,
    ]),
  );
  const covered = new Set(
    CREATION_NEW_TASK_PROFILE_REGISTRY.map(
      (profile) => `${profile.providerId}/${profile.modelName}`,
    ),
  );
  const out: GenerationCapabilityProfile[] = [];
  for (const { def } of visibleProviderDefinitionEntries(db, userId)) {
    const config = enabledByProvider.get(def.id);
    if (!config) continue;
    const whitelist = config.enabledModels.length > 0 ? new Set(config.enabledModels) : null;
    for (const model of def.models) {
      if (model.kind !== "image") continue;
      if (whitelist && !whitelist.has(model.modelName)) continue;
      if ((model.transport ?? def.transport) !== "openai_image") continue;
      if (covered.has(`${def.id}/${model.modelName}`)) continue;
      const declaredAspects = model.aspectRatios
        .map((value) => value.trim())
        .filter((value) => ASPECT_RATIO_SHAPE_RE.test(value));
      const aspectValues = declaredAspects.length > 0 ? declaredAspects : ["1:1", "9:16", "16:9"];
      const modes = model.modes.map((declared) => IMAGE_DEF_MODE_TO_RECIPE_MODE[declared]);
      out.push(
        GenerationCapabilityProfileSchema.parse({
          providerId: def.id,
          modelName: model.modelName,
          profileVersion: DERIVED_OPENAI_IMAGE_PROFILE_VERSION,
          modality: "image",
          channel: DERIVED_OPENAI_IMAGE_CHANNEL,
          responseContract: DERIVED_OPENAI_IMAGE_RESPONSE_CONTRACT,
          modes: modes.map((mode) => derivedOpenAiImageMode(mode, aspectValues)),
        }),
      );
    }
  }
  return out;
}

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
 * unavailable；不探测远端、不猜。20261007 起候选集合并入派生 profile 的 provider——派生条件
 * 即已启用连接，这里统一走 `enabled.has` 判定，派生 provider 自然落成 connected。
 */
export function resolveCreationAvailability(
  db: MuvkaDb,
  userId: string,
): GenerationProviderAvailabilityInput[] {
  const enabled = new Set(
    enabledProviderConfigsForOwner(db, userId).map((entry) => entry.config.providerId),
  );
  return [
    ...new Set([
      ...CREATION_GENERATION_PROFILE_REGISTRY.map((profile) => profile.providerId),
      ...deriveOpenAiImageCreationProfiles(db, userId).map((profile) => profile.providerId),
    ]),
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
 * 20261007：目录对象扩为「静态候选 + 按用户派生的 `openai_image` 图片 profile」，让已连接的
 * 自定义连接（如「火山agent」）与内置连接一样进入模型下拉；族归属走 `creationModelFamilyFor`
 * 的自成一族分支（`提供方名 · 模型名`，rank 99，云端徽标）。
 */
export function buildCreationModelCatalog(
  db: MuvkaDb,
  userId: string,
): CreationModelCatalogEntry[] {
  const availability = new Map(
    resolveCreationAvailability(db, userId).map((entry) => [entry.providerId, entry.state]),
  );
  return sortCatalog(
    [...CREATION_NEW_TASK_PROFILE_REGISTRY, ...deriveOpenAiImageCreationProfiles(db, userId)].map(
      (profile) => {
        const capability = projectGenerationCapabilityForUi(profile);
        // A provider the user registered themselves is "visible" to them only;
        // an unknown id falls back to the raw id, never to a foreign name.
        const providerName =
          findVisibleProviderDefinition(db, userId, profile.providerId)?.name ?? profile.providerId;
        const family = creationModelFamilyFor(capability, providerName);
        const connected = availability.get(profile.providerId) ?? "unavailable";
        // 规格只经唯一解析入口取，且按 profile 实际支持的模式逐个投影；模型不可见时一律视为没有规格。
        const specModel = {
          parameters:
            resolveModelParameterSpecs(db, userId, profile.providerId, profile.modelName) ?? [],
        };
        const parameters = Object.fromEntries(
          capability.modes.map(({ mode }) => [
            mode,
            visibleModelParameterSpecs(specModel, { mode }),
          ]),
        );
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
          parameters,
        };
      },
    ),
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
