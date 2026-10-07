/**
 * 创作首页的模型目录（首页生成卡 · 模型目录）：把能力 profile 归成「模型族」，并给出展示与默认值。
 *
 * 同构（服务端组装、composer 渲染）：一族是创作者实际挑的东西——「MiniMax H3 · 本地」；resolver 只认
 * 具体 profile。本地 H3 一族由三个 ComfyUI 工作流组成（t2v/i2v/ref2va，见
 * `COMFYUI_LOCAL_GENERATION_PROFILES`），composer 按族分组 profile、从族的并集推出模式列表，再把当前
 * 模式钉到该族里服务它的 profile（契约测试 `creationCatalogModel.test.ts`）。
 * 云端族（Seedream 五型、MiniMax H3/H3-Max 云、可灵四型）先在这里声明好标签、部署徽标与推荐
 * 默认值，启用它们只需在 `lib/server/creationGenerationRegistry.ts` 登记 profile，composer 不用加分支。
 * Seedance 2.x 的族声明仍在这里待命（providers 里 `SEEDANCE_GENERATION_PROFILES` 是现成的），
 * 登记进注册表前目录不会出现它们。
 * 边界：本模块只声明族与排序，不判定某家 provider 当前能不能用（按用户解析可用性在
 * `creationGenerationRegistry.ts`）；推荐值只是草稿起点，profile 不接受时 composer 会回落到首个合法值。
 * 能力断言一律以 `packages/providers/src/productionProfiles.ts` 的 profile 条目与上面那个契约测试为准。
 */

import type { GenerationModality, projectGenerationCapabilityForUi } from "@markartland/shared";

/** 目录里一条 profile 的 UI 能力投影，来自共享层的 `projectGenerationCapabilityForUi`。 */
export type CatalogCapability = ReturnType<typeof projectGenerationCapabilityForUi>;

/** 部署位置：`local` 是本地 ComfyUI，`cloud` 是云端 provider。 */
export type CreationModelDeployment = "local" | "cloud";
/** 可用性：`connected` 本人有启用的连接，`degraded` 可用但有降级，`unavailable` 不可提交。 */
export type CreationModelAvailability = "connected" | "degraded" | "unavailable";

/** 一族的起手默认值——是真实可用的生产值，不是「格式兜底」。 */
export interface CreationModelRecommendation {
  /** 画幅，取值来自项目画幅集合（如 "9:16"，见 `packages/shared/src/projectOptions.ts`）。 */
  aspect: string;
  /** 清晰度档位名，按各族 profile 的写法（本地 H3 是 480P/768P/2K，Seedance 是 480p/720p）。 */
  resolution: string;
  /** 视频专用：单镜时长，单位秒。 */
  durationSec?: number;
}

/**
 * 一个清晰度档位对该族意味着什么，展示在档位下方：
 * `draft` 快速预览，`native` 模型原生档，`hd` 原生高清档，`upscaled` 原生渲染后超分
 * （本地 2K 是 768P 生成 + ffmpeg 超分，见 `lib/server/creationHdUpscale.ts`）。
 */
export type ResolutionTierNote = "draft" | "native" | "hd" | "upscaled";

/** 目录里的一条：一条 profile + 它所属族的展示信息。 */
export interface CreationModelCatalogEntry {
  capability: CatalogCapability;
  familyId: string;
  /**
   * Display name of the family ("MiniMax H3" / "ComfyUI 图像" / "Seedance 2.5")
   * — what the composer's model dropdown shows as ONE row per family
   * (20260926 反馈: 模型一栏只显示一个模型总称). Localized server-side so the
   * client never has to derive a brand name from a raw profile id.
   */
  familyLabel: string;
  /** Provider display name backing the family (fallback for unknown families). */
  familyProviderName: string;
  deployment: CreationModelDeployment;
  availability: CreationModelAvailability;
  /** 族内排序权重，越小越靠前（决定 composer 的默认选择）。 */
  rank: number;
  recommended: CreationModelRecommendation;
  /** 档位名 → 档位含义；没有条目的档位不显示说明。 */
  tierNotes: Record<string, ResolutionTierNote>;
}

/** `GET /api/generations/catalog` 的响应体。 */
export interface CreationModelCatalogResponse {
  models: CreationModelCatalogEntry[];
}

/** 一个内置族的声明：靠 `matches` 把具体 profile 认领进族。 */
interface FamilyDeclaration {
  id: string;
  /**
   * Display name of the whole family — the ONE label the composer's model
   * dropdown shows for every profile the family bundles (a runtime picker
   * would otherwise print raw profile ids like
   * `comfyui:comfyui-minimax-h3-configa-ref2va:cwf_…`).
   */
  label: string;
  deployment: CreationModelDeployment;
  rank: number;
  recommended: CreationModelRecommendation;
  tierNotes: Record<string, ResolutionTierNote>;
  /** 按 provider 与 modelName 前缀认领 profile；同族多个 profile 都要落进来。 */
  matches: (providerId: string, modelName: string) => boolean;
}

/*
 * 漫剧生产默认值：竖屏 9:16（项目默认画幅 `DEFAULT_VIDEO_RATIO`）加 5 s 单镜，
 * 落在每个族的合法时长窗口内。
 */
const FAMILY_DECLARATIONS: readonly FamilyDeclaration[] = [
  {
    id: "minimax-h3-local",
    label: "MiniMax H3",
    deployment: "local",
    rank: 10,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "480P": "draft", "768P": "native", "2K": "upscaled" },
    matches: (providerId, modelName) =>
      providerId === "comfyui" &&
      (modelName.startsWith("comfyui-minimax-h3-configa") ||
        modelName.startsWith("comfyui-minimax-h3-studio")),
  },
  /*
   * 20261005 studio 切换：Qwen-Image 2.1 的两张图片工作流（文生图 + 单参考）自成一族，
   * 与旧 Config A 的 H3 图片档分开。原生竖屏 768×1344 ≈ 1 MP；2K/4K 未在服务器上
   * 单独核实，档位下不显示说明（与 20261005 反馈一致）。
   */
  {
    id: "qwen-image-studio",
    label: "Qwen-Image 2.1",
    deployment: "local",
    rank: 10,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: {},
    matches: (providerId, modelName) =>
      providerId === "comfyui" && modelName.startsWith("comfyui-studio-image"),
  },
  {
    id: "comfyui-image-local",
    label: "ComfyUI 图像",
    deployment: "local",
    rank: 10,
    // 20260926 图片规格对齐即梦: K ladder 标清 1.5K / 高清 2K / 超清 4K, default
    // 高清 2K (the reference panel's selected tier). 20261005 反馈: 每档都渲染
    // 同一句「768P 生成 + 超分」读起来是实现细节噪音，档位下不再显示说明
    // （`tierNotes` 留空；服务端管线仍是 768P 渲染 + ffmpeg 静帧超分）。
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: {},
    matches: (providerId, modelName) =>
      providerId === "comfyui" && modelName.startsWith("comfyui-image"),
  },
  /*
   * 20260926: the Ark Seedream builtin (openai_image) joined the creation
   * registry. 20261003 反馈: the bundled "Seedream 图像" family collapsed the
   * five declared Seedream models into ONE dropdown row — but these are
   * distinct creator-facing choices (the settings screen lists them as five
   * models, 即梦 picks between them the same way), so each profile is its own
   * family, labeled with the builtin's display name. Ranks keep the settings
   * order (Pro first); Flash tops at 2K so its tierNotes omit 4K.
   */
  {
    id: "doubao-seedream-5-0-pro",
    label: "Seedream 5.0 Pro",
    deployment: "cloud",
    rank: 20,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1K": "draft", "2K": "native", "4K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "doubao-seedream" && modelName === "doubao-seedream-5-0-pro-260628",
  },
  {
    id: "doubao-seedream-5-0",
    label: "Seedream 5.0",
    deployment: "cloud",
    rank: 21,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1K": "draft", "2K": "native", "4K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "doubao-seedream" && modelName === "doubao-seedream-5-0-260128",
  },
  {
    id: "doubao-seedream-5-0-flash",
    label: "Seedream 5.0 Flash",
    deployment: "cloud",
    rank: 22,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1K": "draft", "2K": "native" },
    matches: (providerId, modelName) =>
      providerId === "doubao-seedream" && modelName === "doubao-seedream-5-0-flash-260915",
  },
  {
    id: "doubao-seedream-4-5",
    label: "Seedream 4.5",
    deployment: "cloud",
    rank: 23,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1K": "draft", "2K": "native", "4K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "doubao-seedream" && modelName === "doubao-seedream-4-5-251128",
  },
  {
    id: "doubao-seedream-4-0",
    label: "Seedream 4.0",
    deployment: "cloud",
    rank: 24,
    recommended: { aspect: "9:16", resolution: "2K" },
    tierNotes: { "1K": "draft", "2K": "native", "4K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "doubao-seedream" && modelName === "doubao-seedream-4-0-250828",
  },
  {
    id: "minimax-h3-cloud",
    label: "MiniMax H3（云端）",
    deployment: "cloud",
    rank: 20,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "768P": "native", "2K": "hd" },
    matches: (providerId, modelName) =>
      providerId === "hailuo-minimax" && modelName === "MiniMax-H3",
  },
  {
    id: "minimax-h3-max-cloud",
    label: "MiniMax H3-Max",
    deployment: "cloud",
    rank: 21,
    recommended: { aspect: "9:16", resolution: "768P", durationSec: 5 },
    tierNotes: { "480P": "draft", "768P": "native" },
    matches: (providerId, modelName) =>
      providerId === "hailuo-minimax" && modelName === "MiniMax-H3-Max",
  },
  {
    id: "seedance-2-5",
    label: "Seedance 2.5",
    deployment: "cloud",
    rank: 30,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "480p": "draft", "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) =>
      providerId === "seedance-volcengine" && modelName.startsWith("doubao-seedance-2-5"),
  },
  {
    id: "seedance-2-0",
    label: "Seedance 2.0",
    deployment: "cloud",
    rank: 31,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "480p": "draft", "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) =>
      providerId === "seedance-volcengine" && modelName.startsWith("doubao-seedance-2-0"),
  },
  /*
   * 20261003 反馈: Kling joins the official cloud video integrations. The
   * unified contract declares four distinct creator-facing models (settings
   * screen + official docs list them separately), so each wire id is its own
   * family — same rule as the Seedream split above. Tier ladder is 720p
   * native / 1080p hd, with 4K on the flagship only; 5s sits inside every
   * declared duration window.
   */
  {
    id: "kling-3-0",
    label: "Kling 3.0",
    deployment: "cloud",
    rank: 40,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "720p": "native", "1080p": "hd", "4k": "hd" },
    matches: (providerId, modelName) => providerId === "kling" && modelName === "kling-3.0",
  },
  {
    id: "kling-3-0-turbo",
    label: "Kling 3.0 Turbo",
    deployment: "cloud",
    rank: 41,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) => providerId === "kling" && modelName === "kling-3.0-turbo",
  },
  {
    id: "kling-2-6",
    label: "Kling 2.6",
    deployment: "cloud",
    rank: 42,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) => providerId === "kling" && modelName === "kling-2.6",
  },
  {
    id: "kling-2-5-turbo",
    label: "Kling 2.5 Turbo",
    deployment: "cloud",
    rank: 43,
    recommended: { aspect: "9:16", resolution: "720p", durationSec: 5 },
    tierNotes: { "720p": "native", "1080p": "hd" },
    matches: (providerId, modelName) => providerId === "kling" && modelName === "kling-2.5-turbo",
  },
];

/** i18n 字典里有展示名的族 id；新增族要同时补字典条目。 */
export const KNOWN_CREATION_MODEL_FAMILIES = FAMILY_DECLARATIONS.map((family) => family.id);

/**
 * 查一条具体 profile 属于哪个族。
 *
 * 命中内置声明时返回它的展示信息；没有声明过的 profile 自成一族——id 用
 * `${providerId}:${modelName}`，rank 排到最后（99），`tierNotes` 为空，
 * 部署位置按「provider 是 comfyui 就是本地」判断，默认值按模态给。
 * 返回类型去掉了 `matches`，调用方拿不到认领规则。
 */
export function creationModelFamilyFor(
  capability: Pick<CatalogCapability, "providerId" | "modelName" | "modality">,
  providerName = capability.providerId,
): Omit<FamilyDeclaration, "matches"> {
  const declared = FAMILY_DECLARATIONS.find((family) =>
    family.matches(capability.providerId, capability.modelName),
  );
  if (declared) {
    const { matches: _matches, ...meta } = declared;
    return meta;
  }
  return {
    id: `${capability.providerId}:${capability.modelName}`,
    label: `${providerName} · ${capability.modelName}`,
    deployment: capability.providerId === "comfyui" ? "local" : "cloud",
    rank: 99,
    tierNotes: {},
    recommended:
      capability.modality === "video"
        ? { aspect: "9:16", resolution: "720p", durationSec: 5 }
        : { aspect: "9:16", resolution: "2K" },
  };
}

/**
 * 目录的确定性排序：先按可用性（connected → degraded → unavailable），再按族 rank，
 * 同级（可用性与 rank 都相同）时保持入参顺序——入参来自注册表的声明顺序，所以**族内
 * profile 的优先级由注册表数组顺序表达**。
 *
 * 这条「同级保序」是必需的，不能退回按 `profileRef` 字典序：族里多个 profile 可能都支持
 * 同一个模式（studio 视频族的 fl2v 声明了 first + first_last，i2v 只声明 first），而
 * `entryForMode` 取第一个命中的 profile。字典序会因 modelName 前缀把 fl2v 排在 i2v 前，
 * 于是「一张首帧图」的草稿被钉到首尾帧工作流而不是推荐的 i2v；按声明顺序排则由注册表
 * 数组（t2v → i2v → fl2v → lipsync）直接决定谁是该模式的主力。
 *
 * 入参不被修改；同一份注册表在任何端排出的顺序都一样，composer 的默认选择依赖这一点。
 */
export function sortCatalog(entries: readonly CreationModelCatalogEntry[]) {
  const availabilityOrder: Record<CreationModelAvailability, number> = {
    connected: 0,
    degraded: 1,
    unavailable: 2,
  };
  // 稳定排序（ES2019 起 Array#sort 保证稳定）：同级保序，即保留注册表声明顺序。
  return [...entries].sort(
    (left, right) =>
      availabilityOrder[left.availability] - availabilityOrder[right.availability] ||
      left.rank - right.rank,
  );
}

/**
 * 取某个模态的目录条目，保持传入顺序。
 *
 * 只是过滤，不重新排序——顺序由 {@link sortCatalog} 负责，调用方两者配合使用。
 */
export function catalogForModality(
  entries: readonly CreationModelCatalogEntry[],
  modality: GenerationModality,
): CreationModelCatalogEntry[] {
  return entries.filter((entry) => entry.capability.modality === modality);
}

/**
 * The composer's visible catalog (20260926 可见性规则): a model family shows
 * in the dropdown iff its provider connection is enabled for this user —
 * availability !== "unavailable". (`degraded` still counts as enabled.)
 *
 * The shell runs the raw `GET /api/generations/catalog` response through this
 * ONCE, before it feeds the dropdown, the boot recommendation, the reconcile
 * path and the capability projection — so a disabled model can neither be
 * offered nor stay pinned, and the trigger can never disagree with the menu.
 */
export function visibleCreationCatalog(
  entries: readonly CreationModelCatalogEntry[],
): CreationModelCatalogEntry[] {
  return entries.filter((entry) => entry.availability !== "unavailable");
}
