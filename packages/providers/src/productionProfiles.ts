/**
 * 生产环境能力契约的事实来源：部署准入判定 + 各 provider 的能力 profile 声明。
 *
 * 两半职责：
 * 1. `resolveCapabilityProfile` 做部署准入——可用能力取五层交集（官方契约 × 已实现的传输 ×
 *    账号权限 × 本地节点/工作流探针 × 实时健康）。只有目录标签不等于可用：账号未知、本地工作流
 *    未探针、健康状态未知都给出显式 gap，而不是返回一个能跑的 profile；
 * 2. 下面的 `*_GENERATION_PROFILE` 是创建页与 validate API 消费的能力声明，按 mode 表达合法组合，
 *    不是各模态上限的笛卡尔积。每个 profile 常量的 JSDoc 写清它声明了什么能力、由哪个契约测试
 *    佐证；没有测试佐证的写「未核实」。
 *
 * 纯同步，绝不发起付费探测：账号配置与已观测的健康/探针证据都由调用方传入。
 */
import {
  type CapabilityProfile,
  type GenerationCapabilityProfile,
  GenerationCapabilityProfileSchema,
  type GenerationMode,
  type PromptStage,
} from "@markartland/shared";
import { z } from "zod";

// ── 服务族：每个族钉住一版官方契约基线 ─────────────────────────────────────────

/** 服务族标识；每个族对应一份官方能力契约基线。 */
export const PRODUCTION_SERVICE_FAMILIES = [
  "minimax_h3_v2",
  "minimax_video_v1",
  "volcengine_ark",
  "comfyui_local",
] as const;
/** `PRODUCTION_SERVICE_FAMILIES` 的取值。 */
export type ProductionServiceFamily = (typeof PRODUCTION_SERVICE_FAMILIES)[number];

/** MiniMax H3 云端可选时长，单位 ms（4–15 秒整秒）。 */
const H3_CLOUD_DURATION_MS = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map((s) => s * 1000);
/** Hailuo v1 旧声明只支持 6 秒与 10 秒，单位 ms。 */
const HAILUO_V1_DURATION_MS = [6_000, 10_000];
/** Volcengine Ark（Seedance 2.5）可选时长，单位 ms，4–30 秒整秒。 */
const ARK_DURATION_MS = Array.from({ length: 27 }, (_, index) => (index + 4) * 1000);

/** 一个服务族的官方契约基线；`resolveCapabilityProfile` 以它为上限做准入。 */
interface ServiceBaseline {
  minDurationMs: number;
  maxDurationMs: number;
  /** 官方支持的分辨率档位字面量，如 `768P`、`1080p`。 */
  resolutions: readonly string[];
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  maxTotalReferences: number;
  audio: "none" | "optional" | "always";
  /** 官方契约声明支持的模式；运行时实现不出来的模式由准入阶段的 `implementedModes` 再收窄。 */
  modes: readonly GenerationMode[];
  promptStage: PromptStage;
  /** 官方支持的画幅字面量；顺序即界面展示顺序。 */
  aspectRatios: readonly string[];
  /** 为 true 时表示这些模式/服务不得在新工作流图里新建，只为老项目的历史与 API 兼容保留。 */
  legacyOnly?: boolean;
}

/** 各服务族精确匹配的 provider wire model id；不在名单里的模型不得借用该族基线。 */
const MODEL_SERVICE_MATCH: Record<ProductionServiceFamily, readonly string[]> = {
  minimax_h3_v2: ["MiniMax-H3"],
  minimax_video_v1: ["MiniMax-Hailuo-2.3", "MiniMax-Hailuo-02"],
  volcengine_ark: ["doubao-seedance-2-5-260628"],
  comfyui_local: ["comfyui-minimax-h3-fl2va", "comfyui-minimax-h3-ref2va"],
};

/** MiniMax H3 云端基线：768P/2K、4–15 秒、原生音画同出；多参考与首尾帧模式互斥。 */
const CLOUD_H3_BASELINE: ServiceBaseline = {
  minDurationMs: 4000,
  maxDurationMs: 15000,
  resolutions: ["768P", "2K"],
  maxImages: 9,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 9,
  audio: "optional",
  // H3 的多参考模式与首/尾帧模式互斥。
  modes: ["text", "first", "last", "first_last", "reference"],
  promptStage: "creative_instruction",
  aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
};

/** Hailuo v1 旧族基线：512P/768P/1080P、6–10 秒、无音频；模式受官方旧契约限制。 */
const HAILUO_V1_BASELINE: ServiceBaseline = {
  minDurationMs: 6000,
  maxDurationMs: 10000,
  resolutions: ["512P", "768P", "1080P"],
  maxImages: 2,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 2,
  audio: "none",
  modes: ["text", "first", "last", "first_last"],
  promptStage: "creative_instruction",
  aspectRatios: ["16:9", "4:3", "1:1", "3:4", "9:16"],
};

/**
 * Seedance 2.5（Volcengine Ark）能力基线。
 *
 * 参考上限（按官方 Seedance 2.5 产品规格）：
 * - maxImages：30（首/尾帧输入也占这个额度）
 * - maxVideos：10（做运动参考或 edit/extend 源片的视频数量）
 * - maxAudios：10（参考音频条数）
 * - maxTotalReferences：50（三种参考模态合计上限）
 *
 * 模式：
 * - `text`：文生视频，不需要参考素材
 * - `first`／`last`：文本 + 单帧作视觉锚点
 * - `first_last`：文本 + 首尾两帧
 * - `reference`：多模态参考（图、视频、音频）
 * - `edit`：源视频 + 提示词 + 可选参考；`duration=-1`（自动）
 * - `extend`：源视频 + 提示词 + 可选参考；`duration=-1`（自动）
 *
 * edit/extend 约束：
 * - 必须有明确的参考视频（要编辑或续写的源片）
 * - `durationSec` 必须是 -1（从源片自动识别），由 `vendorVideo.ts` 的
 *   `validateVendorVideoParams` 校验
 * - 这两个模式只在能力探针确认后才对外声明；未探针的账号拿到的是不含 edit/extend 的模式集
 */
const ARK_BASELINE: ServiceBaseline = {
  minDurationMs: 4000,
  maxDurationMs: 30000,
  resolutions: ["480p", "720p", "1080p"],
  maxImages: 30,
  maxVideos: 10,
  maxAudios: 10,
  maxTotalReferences: 50,
  audio: "optional",
  // Seedance 2.5 支持带参考视频的 edit/extend，时长用 -1 自动。
  modes: ["text", "first", "last", "first_last", "reference", "edit", "extend"],
  promptStage: "creative_instruction",
  aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
};

/** 本地 H3 是另一套能力：时长与 prompt 阶段独立，分辨率只认工作流探针，
 * 绝不从云端基线继承。 */
const LOCAL_H3_BASELINE: ServiceBaseline = {
  minDurationMs: 4000,
  maxDurationMs: 15000,
  resolutions: ["768P"],
  maxImages: 9,
  maxVideos: 0,
  maxAudios: 0,
  maxTotalReferences: 9,
  audio: "optional",
  modes: ["text", "first", "last", "first_last", "reference"],
  promptStage: "h3_rewrite",
  aspectRatios: ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"],
};

/**
 * 取服务族基线；Hailuo v1 的两个旧声明各有自己的模式集合，其余模型走该族默认基线。
 * 纯查表，不做能力推断。
 */
function baselineFor(service: ProductionServiceFamily, modelName: string): ServiceBaseline {
  if (service === "minimax_h3_v2") return CLOUD_H3_BASELINE;
  if (service === "volcengine_ark") return ARK_BASELINE;
  if (service === "comfyui_local") return LOCAL_H3_BASELINE;
  // v1 Hailuo 家族：两个旧声明保留各自的精确契约。
  if (modelName === "MiniMax-Hailuo-2.3") {
    return { ...HAILUO_V1_BASELINE, modes: ["text", "first"] };
  }
  return HAILUO_V1_BASELINE;
}

// ── 准入证据 ──────────────────────────────────────────────────────────────────

/**
 * 已观测到的部署健康状态。除 `unknown` 外有 healthy／degraded／down 三态；`unknown` 同样会挡住
 * 准入，不能当作健康。`checkedAtMs` 是观测时刻（epoch ms）。
 */
export const ProfileHealthSchema = z
  .object({
    status: z.enum(["unknown", "healthy", "degraded", "down"]),
    checkedAtMs: z.number().int().nonnegative(),
  })
  .strict();

/**
 * 本地 ComfyUI 节点/工作流的真实探针结果；`comfyui_local` 服务族准入的必要证据。
 */
export const WorkflowProbeSchema = z
  .object({
    /** 注册的工作流 id。 */
    workflowId: z.string().min(1),
    /** 被探针的工作流内容 hash。 */
    workflowHash: z.string().min(1).max(256),
    /** 节点映射约定版本，适配层按它读节点参数。 */
    nodeMappingVersion: z.string().min(1).max(100),
    /** 被探针的图实际能产出的分辨率（例如带 2K 重绘循环）。 */
    resolutions: z.array(z.string().min(1)).min(1),
  })
  .strict();
/** `WorkflowProbeSchema` 的解析后类型。 */
export type WorkflowProbe = z.infer<typeof WorkflowProbeSchema>;

/** `resolveCapabilityProfile` 的入参：调用方提供账号、健康与探针证据。 */
export interface ResolveCapabilityProfileInput {
  service: ProductionServiceFamily;
  /** 精确的 provider 模型 id，如 `MiniMax-H3`、`doubao-seedance-2-5-260628`。 */
  modelName: string;
  /** profile 的展示名。 */
  label?: string;
  /** 只有确实存在可用账号/配置时才传 true。 */
  accountEnabled?: boolean;
  /** 既往观测的健康状态；缺省为 unknown，会挡住准入。 */
  health?: z.infer<typeof ProfileHealthSchema>;
  /** `comfyui_local` 必填；来自 B-04 的真实节点探针。 */
  workflowProbe?: WorkflowProbe;
  /** 对基线模式的运行时收窄（传输层实际实现了哪些）。 */
  implementedModes?: readonly GenerationMode[];
}

/**
 * 准入缺口。每个 gap 都是「这一层证据不足」，不是可忽略的警告：
 * - `model_not_declared`：模型 id 不在该服务族的声明名单里；
 * - `workflow_no_supported_resolution`：本地探针的分辨率与模型契约无交集；
 * - `account_not_configured`：没有可用账号；
 * - `health_unknown`／`health_down`：没有健康证据或部署已观测为 down；
 * - `workflow_not_probed`：本地 H3 缺少真实节点/工作流探针；
 * - `adapter_modes_unverified`：未提供传输层已实现的模式集合；
 * - `mode_not_implemented`：传输层声明的模式不在官方契约里。
 */
export type ProfileAdmissionGap =
  | { code: "model_not_declared"; detail: string }
  | { code: "workflow_no_supported_resolution"; detail: string }
  | { code: "account_not_configured"; detail: string }
  | { code: "health_unknown"; detail: string }
  | { code: "health_down"; detail: string }
  | { code: "workflow_not_probed"; detail: string }
  | { code: "adapter_modes_unverified"; detail: string }
  | { code: "mode_not_implemented"; detail: string };

/** 一次准入的结论：可用时带 profile，不可用时带全部 gap。 */
export interface ResolvedCapabilityProfile {
  status: "available" | "unavailable";
  /** `unavailable` 时为 `null`，绝不返回半可用 profile。 */
  profile: CapabilityProfile | null;
  gaps: ProfileAdmissionGap[];
  /** 冻结的契约版本，固定按发布走，不是健康检查时间戳。 */
  profileVersion: number;
}

/** 当前能力契约版本；契约发生破坏性变更时才递增。 */
export const PRODUCTION_PROFILE_VERSION = 1;

/**
 * 解析一个部署的准入结论。确定且不走网络：同样输入永远得到同样的 profile
 * （便于生成稳定的内容指纹）。
 */
export function resolveCapabilityProfile(
  input: ResolveCapabilityProfileInput,
): ResolvedCapabilityProfile {
  const gaps: ProfileAdmissionGap[] = [];
  const baseline = baselineFor(input.service, input.modelName);

  if (!MODEL_SERVICE_MATCH[input.service].includes(input.modelName)) {
    gaps.push({
      code: "model_not_declared",
      detail: `${input.modelName} is not declared for ${input.service}`,
    });
  }

  if (input.accountEnabled !== true) {
    gaps.push({
      code: "account_not_configured",
      detail: `no working account for ${input.service}/${input.modelName}`,
    });
  }
  const health = input.health ?? { status: "unknown" as const, checkedAtMs: 0 };
  if (health.status === "unknown") {
    gaps.push({ code: "health_unknown", detail: "no health evidence has been observed" });
  } else if (health.status === "down") {
    gaps.push({ code: "health_down", detail: "deployment observed down" });
  }

  let workflow: CapabilityProfile["workflow"];
  if (input.service === "comfyui_local") {
    if (!input.workflowProbe) {
      gaps.push({
        code: "workflow_not_probed",
        detail: "local H3 needs a real node/workflow probe before admission",
      });
    } else {
      workflow = {
        workflowId: input.workflowProbe.workflowId,
        workflowHash: input.workflowProbe.workflowHash,
        nodeMappingVersion: input.workflowProbe.nodeMappingVersion,
      };
    }
  }

  // 官方基线不等于这个适配器已经实现了每个模式。调用方必须给出传输层实际观测到的模式集合；
  // 不传就是一条准入缺口，不能默认当成全都支持。
  const implemented = input.implementedModes ?? [];
  if (input.implementedModes === undefined) {
    gaps.push({
      code: "adapter_modes_unverified",
      detail: "transport adapter mode support has not been verified",
    });
  } else if (implemented.length === 0) {
    gaps.push({
      code: "adapter_modes_unverified",
      detail: "transport adapter reported no implemented modes",
    });
  }
  const unsupported = implemented.filter((mode) => !baseline.modes.includes(mode));
  for (const mode of unsupported) {
    gaps.push({
      code: "mode_not_implemented",
      detail: `mode ${mode} is not in the ${input.service} official contract`,
    });
  }

  if (gaps.length > 0) {
    return {
      status: "unavailable",
      profile: null,
      gaps,
      profileVersion: PRODUCTION_PROFILE_VERSION,
    };
  }

  const resolutions =
    input.service === "comfyui_local" && input.workflowProbe
      ? input.workflowProbe.resolutions.filter((resolution) =>
          baseline.resolutions.includes(resolution),
        )
      : [...baseline.resolutions];

  if (input.service === "comfyui_local" && input.workflowProbe && resolutions.length === 0) {
    gaps.push({
      code: "workflow_no_supported_resolution",
      detail: "local workflow probe exposes no resolution in the model contract",
    });
  }

  if (gaps.length > 0) {
    return {
      status: "unavailable",
      profile: null,
      gaps,
      profileVersion: PRODUCTION_PROFILE_VERSION,
    };
  }

  const profile: CapabilityProfile = {
    profileId: `${input.service}:${input.modelName}`,
    profileVersion: PRODUCTION_PROFILE_VERSION,
    provider: input.service.split("_")[0] ?? input.service,
    service: input.service,
    modelId: input.modelName,
    modes: [...implemented.filter((mode) => baseline.modes.includes(mode))],
    promptStage: baseline.promptStage,
    constraints: {
      minDurationMs: baseline.minDurationMs,
      maxDurationMs: baseline.maxDurationMs,
      maxImages: baseline.maxImages,
      maxVideos: baseline.maxVideos,
      maxAudios: baseline.maxAudios,
      maxTotalReferences: baseline.maxTotalReferences,
      audio: baseline.audio,
      // 本地部署不继承没探到的分辨率；这里的回退只是满足 schema 的 min(1)，
      // 不会给出未经探针确认的档位。
      resolutions: resolutions.length > 0 ? resolutions : [...baseline.resolutions],
      aspectRatios: [...baseline.aspectRatios],
    },
    exclusiveModePairs:
      input.service === "minimax_h3_v2" || input.service === "comfyui_local"
        ? [
            ["first_last", "reference"],
            ["first", "reference"],
            ["last", "reference"],
          ]
        : [],
    accountEnabled: true,
    health,
    ...(workflow ? { workflow } : {}),
  };

  return { status: "available", profile, gaps: [], profileVersion: PRODUCTION_PROFILE_VERSION };
}

// ── Seedance 2.5 能力快照 ─────────────────────────────────────────────────────

/**
 * 探测 Seedance 2.5（Volcengine Ark）账号得到的能力证据。账号首次配置时跑一次，之后定期刷新。
 * 未知或未探到的能力不对外声明为可用。
 */
export interface SeedanceProbeEvidence {
  /** 是否已用真实 API 调用成功探过这个账号。 */
  accountProbed: boolean;
  /** 探针确认可用的模式。 */
  verifiedModes: readonly GenerationMode[];
  /** 一次成功生成观测到的最大时长，单位秒。 */
  maxObservedDurationSec?: number;
}

/**
 * 当前 Seedance 2.5 能力状态的快照：官方契约基线与账号探针确认结果的交集。调用方据此填
 * `implementedModes`，并收窄 `ResolveCapabilityProfileInput` 里的时长上限。
 * 返回可用模式、生效最大时长（ms）与基线参考上限，后四者直接来自 `ARK_BASELINE`。
 *
 * @param probe 该账号的最新探针证据
 */
export function seedanceCapabilitySnapshot(probe: SeedanceProbeEvidence): {
  modes: readonly GenerationMode[];
  maxDurationMs: number;
  maxImages: number;
  maxVideos: number;
  maxAudios: number;
  maxTotalReferences: number;
  editExtendAvailable: boolean;
} {
  // 常驻模式先放进去：text 与单帧模式属 Seedance 核心契约，不是可选特性。
  const modes: GenerationMode[] = ["text", "first", "last", "first_last"];

  // reference 同样常驻：图/视频/音频参考是 Seedance 2.5 的基本能力。
  modes.push("reference");

  // edit/extend 必须有探针确认——它们取决于具体 API 通道与账号权限。
  const verifiedSet = new Set(probe.verifiedModes);
  const editExtendAvailable =
    probe.accountProbed && verifiedSet.has("edit") && verifiedSet.has("extend");
  if (editExtendAvailable) {
    modes.push("edit", "extend");
  }

  // 时长取探针观测到的最大值，并以基线契约（30 秒 / 30000 ms）为上限。
  const maxDurationSec = Math.min(
    probe.maxObservedDurationSec ?? ARK_BASELINE.maxDurationMs / 1000,
    ARK_BASELINE.maxDurationMs / 1000,
  );

  return {
    modes,
    maxDurationMs: Math.round(maxDurationSec * 1000),
    maxImages: ARK_BASELINE.maxImages,
    maxVideos: ARK_BASELINE.maxVideos,
    maxAudios: ARK_BASELINE.maxAudios,
    maxTotalReferences: ARK_BASELINE.maxTotalReferences,
    editExtendAvailable,
  };
}

/** 各服务族的可选时长枚举，值单位 ms；本地族与云端 H3 共用同一套秒数。 */
export const DURATION_MS_BY_SERVICE = {
  minimax_h3_v2: H3_CLOUD_DURATION_MS,
  minimax_video_v1: HAILUO_V1_DURATION_MS,
  volcengine_ark: ARK_DURATION_MS,
  comfyui_local: H3_CLOUD_DURATION_MS,
} as const;

// ── 创建页组合能力 profile（首页会话式生成与项目选择 D-018）────────────────────
//
// 新一代 `GenerationCapabilityProfile` 声明，由 `resolveGenerationProfile` 与 validate API 消费。
// 按 mode 表达合法组合，不是把各模态上限做笛卡尔积。官方契约（2026-09-12 核实，见
// .markgate/research/2026-09-11-首页会话式生成与项目选择/notes.md）：
// - MiniMax-H3：768P/2K，整秒 4–15 s，原生 24 fps、32 kHz 立体声。输出音频恒开——官方 V2 API
//   没有音频开关，适配器不得发送；
// - FL2VA：0–2 张首/尾帧图（modes first/last/first_last）；
// - Ref2VA：≤9 图、≤3 视频、≤3 音频，混合总计 ≤12；与 FL2VA 互斥（不同 recipe mode，互斥是
//   结构性的）；
// - MiniMax-H3-Max：480P/768P，5–15 s；不支持多模态参考。

/** H3 云端模型 wire id。 */
export const MINIMAX_H3_MODEL = "MiniMax-H3";
/** H3-Max 云端模型 wire id；参考能力比 H3 弱，两者不得混用。 */
export const MINIMAX_H3_MAX_MODEL = "MiniMax-H3-Max";
/** `/v2/video_generation` 系列端点使用的 V2 创建/查询契约名。 */
export const MINIMAX_VIDEO_V2_RESPONSE_CONTRACT = "minimax_video_v2";
/** 提交任务的 V2 端点路径。 */
export const MINIMAX_VIDEO_V2_CREATE_ENDPOINT = "/v2/video_generation";
/** 查询任务的 V2 端点路径。 */
export const MINIMAX_VIDEO_V2_QUERY_ENDPOINT = "/v2/query/video_generation";

/** 传输层通道名，`minimax_h3_v2` 服务族据此路由到 V2 端点。 */
export const MINIMAX_CLOUD_CHANNEL = "minimax_h3_v2";
/** 生成侧 provider id，对应 builtin provider 定义。 */
export const MINIMAX_GENERATION_PROVIDER_ID = "hailuo-minimax";

/** H3 系列官方画幅档位。 */
const MINIMAX_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;
/** H3 可选时长，单位秒，整秒 4–15。 */
const H3_DURATIONS_SEC = Array.from({ length: 12 }, (_, index) => index + 4); // 4..15
/** H3-Max 可选时长，单位秒，整秒 5–15。 */
const H3_MAX_DURATIONS_SEC = Array.from({ length: 11 }, (_, index) => index + 5); // 5..15

/** 云端 H3 的分辨率 × 时长矩阵：768P 与 2K 共用同一套秒数。 */
function h3ResolutionDurations(durationsSec: number[]) {
  return [
    { resolution: "768P", durationsSec },
    { resolution: "2K", durationsSec },
  ];
}

/** H3-Max 的分辨率 × 时长矩阵：480P 与 768P，没有 2K。 */
function h3MaxResolutionDurations(durationsSec: number[]) {
  return [
    { resolution: "480P", durationsSec },
    { resolution: "768P", durationsSec },
  ];
}

/**
 * 造一个 H3 帧模式声明。`first`／`last` 各要一张帧图，`first_last` 首尾各一张；
 * H3 的音频恒开且支持原生/24 fps 两种帧率策略。
 */
function h3FrameModeCapability(
  mode: "first" | "last" | "first_last",
  durationsSec: number[],
  resolutions: ReturnType<typeof h3ResolutionDurations>,
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "first"
      ? [{ role: "first_frame" as const, min: 1, max: 1 }]
      : mode === "last"
        ? [{ role: "last_frame" as const, min: 1, max: 1 }]
        : [
            { role: "first_frame" as const, min: 1, max: 1 },
            { role: "last_frame" as const, min: 1, max: 1 },
          ];
  return {
    mode,
    endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "first_last" ? 2 : 1,
    aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
    resolutionDurations: resolutions,
    audioOutput: "always",
    frameRatePolicies: ["provider_native", "24fps"],
    economyMode: false,
  };
}

const MINIMAX_H3_TEXT_MODE: GenerationCapabilityProfile["modes"][number] = {
  mode: "text",
  endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
  inputs: [],
  maxMixedInputs: 0,
  // 文本模式必须给固定画幅（D-018）：adaptive 会报字段级错误。
  aspect: { kind: "fixed", values: [...MINIMAX_ASPECT_RATIOS] },
  resolutionDurations: h3ResolutionDurations(H3_DURATIONS_SEC),
  audioOutput: "always",
  frameRatePolicies: ["provider_native", "24fps"],
  economyMode: false,
};

const MINIMAX_H3_REFERENCE_MODE: GenerationCapabilityProfile["modes"][number] = {
  mode: "reference",
  endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
  // Ref2VA：≤9 图、≤3 视频、≤3 音频，混合总计 ≤12。官方的格式/大小/时长限制在
  // 上传与编译阶段校验，这里不编造一个时长上限。
  inputs: [
    { role: "reference_image", min: 0, max: 9 },
    { role: "reference_video", min: 0, max: 3 },
    { role: "reference_audio", min: 0, max: 3 },
  ],
  maxMixedInputs: 12,
  // 按官方规格，参考模式接受 adaptive 或固定画幅。
  aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
  resolutionDurations: h3ResolutionDurations(H3_DURATIONS_SEC),
  audioOutput: "always",
  frameRatePolicies: ["provider_native", "24fps"],
  economyMode: false,
};

/**
 * MiniMax-H3 云端 profile。声明 text/first/last/first_last/reference 五个模式，
 * 768P/2K、整秒 4–15 s、音频恒开；Ref2VA 的 9 图 / 3 视频 / 3 音频 / 混合 12 上限靠
 * `maxMixedInputs` 表达而非各模态笛卡尔积。
 * 契约证据：`__tests__/productionProfiles.test.ts`（D-018）与
 * `__tests__/generationContractMatrix.test.ts` 的 MiniMax H3 V2 矩阵。
 * 模块加载时即 parse，声明不合法直接让进程起不来，而不是悄悄提供非法组合。
 */
export const MINIMAX_H3_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: MINIMAX_GENERATION_PROVIDER_ID,
    modelName: MINIMAX_H3_MODEL,
    profileVersion: "2026-09-h3-v2",
    modality: "video",
    channel: MINIMAX_CLOUD_CHANNEL,
    responseContract: MINIMAX_VIDEO_V2_RESPONSE_CONTRACT,
    modes: [
      MINIMAX_H3_TEXT_MODE,
      h3FrameModeCapability("first", H3_DURATIONS_SEC, h3ResolutionDurations(H3_DURATIONS_SEC)),
      h3FrameModeCapability("last", H3_DURATIONS_SEC, h3ResolutionDurations(H3_DURATIONS_SEC)),
      h3FrameModeCapability(
        "first_last",
        H3_DURATIONS_SEC,
        h3ResolutionDurations(H3_DURATIONS_SEC),
      ),
      MINIMAX_H3_REFERENCE_MODE,
    ],
  });

/**
 * MiniMax-H3-Max 云端 profile：质量更高的档位、起送时长更短，且明确不支持多模态参考——
 * 不得继承 H3 的参考矩阵。
 * 声明 first/last/first_last/text 四个模式，480P/768P，整秒 5–15 s。
 * 契约证据：`__tests__/productionProfiles.test.ts`（H3-Max 严格弱于 H3）。
 */
export const MINIMAX_H3_MAX_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: MINIMAX_GENERATION_PROVIDER_ID,
    modelName: MINIMAX_H3_MAX_MODEL,
    profileVersion: "2026-09-h3-max-v2",
    modality: "video",
    channel: MINIMAX_CLOUD_CHANNEL,
    responseContract: MINIMAX_VIDEO_V2_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "text",
        endpoint: MINIMAX_VIDEO_V2_CREATE_ENDPOINT,
        inputs: [],
        maxMixedInputs: 0,
        aspect: { kind: "fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
        audioOutput: "always",
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
      h3FrameModeCapability(
        "first",
        H3_MAX_DURATIONS_SEC,
        h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
      ),
      h3FrameModeCapability(
        "last",
        H3_MAX_DURATIONS_SEC,
        h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
      ),
      h3FrameModeCapability(
        "first_last",
        H3_MAX_DURATIONS_SEC,
        h3MaxResolutionDurations(H3_MAX_DURATIONS_SEC),
      ),
    ],
  });

/**
 * MiniMax 云端全部生成 profile，注册给 resolver 使用。
 * 契约证据：`__tests__/productionProfiles.test.ts`（两个条目、顺序为 H3 后 H3-Max）。
 */
export const MINIMAX_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  MINIMAX_H3_GENERATION_PROFILE,
  MINIMAX_H3_MAX_GENERATION_PROFILE,
];

// ── Vidu Q3 组合能力 profile（首页会话式生成与项目选择 D-019）──────────────────
//
// 官方契约 2026-09-12 对 platform.vidu.com 的端点页核实
// （text2video / img2video / start-end2video / reference2video）：
// - wire model id 官方全小写：viduq3-turbo / viduq3-pro（builtin 已从混用大小写
//   校正；展示 label "Vidu Q3 Turbo/Pro" 保持不变）。账号/地区侧实际接受值未用
//   真实凭据验证，canary 复核。
// - 540p/720p/1080p；text/img/start-end 官方 1–16 秒；reference 各端点页之间
//   不一致（turbo 3–16、pro 未在 model 值列表确认），保守声明 4–8 秒并以官方
//   端点页为准，canary 复核。
// - audio 参数仅 q3 支持且默认 true 可关 → text/img/start-end 声明 optional；
//   reference 两个变体的音频参数表不一致（Q3 reference 音频支持未验证），保守
//   声明 none，canary 复核。
// - off_peak 在 text/img/start-end 三个端点页确认支持（无模型限制）；reference
//   端点页表述与音频交互未验证，保守声明 false，canary 复核。off_peak 最长
//   48 小时，UI 必须显式提示，不得作为普通速度档静默启用。
// - img/start-end 官方无 aspect_ratio 参数（输出跟随输入帧）→ input_derived；
//   text 固定五档画幅；reference 输出跟随参考图且端点页未列 aspect_ratio，
//   保守 input_derived，canary 复核。
// - BGM 是独立能力且官方明确 q3 不支持 bgm，不能与音画同步混为一个开关，
//   因此不进入本 profile。

/** 生成侧 provider id。 */
export const VIDU_GENERATION_PROVIDER_ID = "vidu";
/** 传输层通道名，对应 `/ent/v2` 这组端点。 */
export const VIDU_ENT_V2_CHANNEL = "vidu_ent_v2";
/** `/ent/v2` 系列的响应契约名。 */
export const VIDU_VIDEO_V2_RESPONSE_CONTRACT = "vidu_video_v2";
/** Q3 Turbo 的官方全小写 wire id。 */
export const VIDU_Q3_TURBO_MODEL = "viduq3-turbo";
/** Q3 Pro 的官方全小写 wire id。 */
export const VIDU_Q3_PRO_MODEL = "viduq3-pro";

/** 完整端点路径（builtin baseUrl 已含 /ent/v2，profile 声明完整路径便于审计）；本条是 text 模式端点。 */
export const VIDU_TEXT2VIDEO_ENDPOINT = "/ent/v2/text2video";
/** first 模式（图生视频）端点。 */
export const VIDU_IMG2VIDEO_ENDPOINT = "/ent/v2/img2video";
/** first_last 模式（首尾帧）端点。 */
export const VIDU_START_END2VIDEO_ENDPOINT = "/ent/v2/start-end2video";
/** reference 模式端点。 */
export const VIDU_REFERENCE2VIDEO_ENDPOINT = "/ent/v2/reference2video";

/** Q3 官方画幅档位。 */
const VIDU_ASPECT_RATIOS = ["16:9", "9:16", "3:4", "4:3", "1:1"] as const;
/** text/img/start-end 三个端点的时长枚举，单位秒，1–16。 */
const VIDU_Q3_DURATIONS_SEC = Array.from({ length: 16 }, (_, index) => index + 1); // 1..16
// reference mode 保守窗口 4..8：以官方端点页为准，canary 复核。
const VIDU_Q3_REFERENCE_DURATIONS_SEC = Array.from({ length: 5 }, (_, index) => index + 4); // 4..8

/** 540p/720p/1080p 三档共用同一套秒数。 */
function viduResolutionDurations(durationsSec: number[]) {
  return [
    { resolution: "540p", durationsSec },
    { resolution: "720p", durationsSec },
    { resolution: "1080p", durationsSec },
  ];
}

/**
 * Q3 四个模式的声明：text→text2video、first→img2video、first_last→start-end2video、
 * reference→reference2video。参考模式的上限沿用 builtin `maxReferenceImages=2`，
 * 各字段的保守取值理由写在每个模式旁。
 */
function viduQ3Modes(): GenerationCapabilityProfile["modes"] {
  return [
    {
      mode: "text",
      endpoint: VIDU_TEXT2VIDEO_ENDPOINT,
      inputs: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: [...VIDU_ASPECT_RATIOS] },
      resolutionDurations: viduResolutionDurations(VIDU_Q3_DURATIONS_SEC),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      // off_peak 最长 48 小时，UI 必须显式提示。
      economyMode: true,
    },
    {
      mode: "first",
      endpoint: VIDU_IMG2VIDEO_ENDPOINT,
      inputs: [{ role: "first_frame", min: 1, max: 1 }],
      maxMixedInputs: 1,
      // img2video 无 aspect_ratio 参数，输出画幅跟随输入图。
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: viduResolutionDurations(VIDU_Q3_DURATIONS_SEC),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      // off_peak 最长 48 小时，UI 必须显式提示。
      economyMode: true,
    },
    {
      mode: "first_last",
      endpoint: VIDU_START_END2VIDEO_ENDPOINT,
      inputs: [
        { role: "first_frame", min: 1, max: 1 },
        { role: "last_frame", min: 1, max: 1 },
      ],
      maxMixedInputs: 2,
      // start-end2video 无 aspect_ratio 参数，输出画幅跟随首尾帧。
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: viduResolutionDurations(VIDU_Q3_DURATIONS_SEC),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      // off_peak 最长 48 小时，UI 必须显式提示。
      economyMode: true,
    },
    {
      mode: "reference",
      endpoint: VIDU_REFERENCE2VIDEO_ENDPOINT,
      // 官方 subjects 上限高于本值；保守沿用 builtin maxReferenceImages=2，
      // canary 复核。
      inputs: [{ role: "reference_image", min: 1, max: 2 }],
      maxMixedInputs: 2,
      // reference 输出画幅跟随参考图，端点页未列 aspect_ratio，canary 复核。
      aspect: { kind: "input_derived", values: [] },
      // reference 时长保守声明 4–8 秒：官方端点页之间不一致，以官方端点页为准，
      // canary 复核。
      resolutionDurations: viduResolutionDurations(VIDU_Q3_REFERENCE_DURATIONS_SEC),
      // Q3 reference 音频支持未验证（两个变体的参数表不一致），保守声明 none，
      // canary 复核。
      audioOutput: "none",
      frameRatePolicies: ["provider_native"],
      // off_peak 在 reference 端点页的表述与音频交互未验证，保守关闭，canary 复核。
      economyMode: false,
    },
  ];
}

/** 按 modelName 造一个 Q3 profile；两个型号只差 wire id，模式声明相同。 */
function viduQ3Profile(modelName: string): GenerationCapabilityProfile {
  return GenerationCapabilityProfileSchema.parse({
    providerId: VIDU_GENERATION_PROVIDER_ID,
    modelName,
    profileVersion: "2026-09-vidu-q3",
    modality: "video",
    channel: VIDU_ENT_V2_CHANNEL,
    responseContract: VIDU_VIDEO_V2_RESPONSE_CONTRACT,
    modes: viduQ3Modes(),
  });
}

/**
 * Vidu Q3 Turbo profile：540p/720p/1080p；text/img/start-end 1–16 s、参考模式保守 4–8 s；
 * 音频在 text/img/start-end 为可选、参考模式为 none；off_peak 只在已验证的三个模式上开。
 * 账号/地区侧的实际接受值未用真实凭据验证（未核实），canary 复核。
 * 契约证据：`__tests__/viduProfiles.test.ts`（D-019）与
 * `__tests__/generationContractMatrix.test.ts` 的 Vidu Q3 矩阵。
 */
export const VIDU_Q3_TURBO_GENERATION_PROFILE = viduQ3Profile(VIDU_Q3_TURBO_MODEL);
/** Vidu Q3 Pro：模式声明与 Turbo 相同，wire id 不同；同样有未核实的账号侧差异。 */
export const VIDU_Q3_PRO_GENERATION_PROFILE = viduQ3Profile(VIDU_Q3_PRO_MODEL);

/** Vidu Q3 全部 profile，注册给 resolver 使用；wire id 保持 builtin 的全小写。 */
export const VIDU_Q3_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  VIDU_Q3_TURBO_GENERATION_PROFILE,
  VIDU_Q3_PRO_GENERATION_PROFILE,
];

// ── Seedance 2.0 / 2.5 组合能力 profile（首页会话式生成与项目选择 D-020）───────
//
// 两个彼此独立的 profile，2.0 与 2.5 绝不共用一个宽时长上限：
// - 2.0：4–15 秒；modes 保守声明 text/first/first_last/reference，edit/extend
//   待 2.0 端点确认后版本化追加。
// - 2.5：4–30 秒；modes text/first/first_last/reference/edit/extend。
// 官方契约 2026-09-12 对 BytePlus video_gen_enhanced 页面核实（Volcengine Ark 国际站同模型
// 家族；Ark 中国站文档页 JS 渲染无法抓取，参数面以国际站 + builtin 既有声明交叉核对，canary
// 复核）：
// - 分辨率 480p/720p 声明给全部 mode×时长；1080p 仅声明给 text/first/first_last——
//   官方「1080p 不支持参考图场景」，edit/extend 输出跟随源视频也保守不声明。
// - 4K 整体不声明：仅国际站对 2.0 列出 4k（10-bit），mode×时长组合无法核实，canary 复核。
// - audioOutput optional：generate_audio 官方可开可关。
// - frameRatePolicies 仅 provider_native：官方固定 24fps 输出，暂不支持帧率调节。
// - economyMode false：Ark 端点无 off_peak。

/** 生成侧 provider id。 */
export const SEEDANCE_GENERATION_PROVIDER_ID = "seedance-volcengine";
/** 传输层通道名，对应 Volcengine Ark 的视频生成端点。 */
export const SEEDANCE_ARK_CHANNEL = "volcengine_ark";
/** Ark 视频生成响应契约名。 */
export const VOLCENGINE_ARK_VIDEO_RESPONSE_CONTRACT = "volcengine_ark_video";
/** Ark 任务路径：POST 此路径提交，GET 同路径加 `/{taskId}` 查询。 */
export const VOLCENGINE_ARK_VIDEO_ENDPOINT = "/api/v3/contents/generations/tasks";
/** Seedance 2.0 的 Ark wire id。 */
export const SEEDANCE_2_0_MODEL = "doubao-seedance-2-0-260128";
/** Seedance 2.5 的 Ark wire id。 */
export const SEEDANCE_2_5_MODEL = "doubao-seedance-2-5-260628";

/**
 * return_last_frame 由编译层/worker 消费，不进 capability schema。
 * 官方 video_gen_enhanced 将 return_last_frame 列为任务级参数（Seedance 2.x
 * 系列确认支持）；1.5 Pro 未出现在该文档的模型列表，保守声明 false，canary 复核。
 * generic-video 模板的 "seedance-2-0" 属 generic_async_job 传输而非
 * seedance-volcengine provider，不进入此映射。
 */
export const SEEDANCE_RETURN_LAST_FRAME_SUPPORT: Readonly<Record<string, boolean>> = {
  [SEEDANCE_2_5_MODEL]: true,
  [SEEDANCE_2_0_MODEL]: true,
  "doubao-seedance-1-5-pro-251215": false,
};

/** Seedance 2.0 可选时长，单位秒，整秒 4–15。 */
const SEEDANCE_2_0_DURATIONS_SEC = Array.from({ length: 12 }, (_, index) => index + 4); // 4..15
/** Seedance 2.5 可选时长，单位秒，整秒 4–30。 */
const SEEDANCE_2_5_DURATIONS_SEC = Array.from({ length: 27 }, (_, index) => index + 4); // 4..30
/** Seedance 2.x 官方画幅档位。 */
const SEEDANCE_ASPECT_RATIOS = ["21:9", "16:9", "4:3", "1:1", "3:4", "9:16"] as const;

/** 按 `with1080p` 决定要不要给这一组时长加上 1080p 档位。 */
function seedanceResolutionDurations(
  durationsSec: number[],
  options: { with1080p: boolean },
): GenerationCapabilityProfile["modes"][number]["resolutionDurations"] {
  const entries: GenerationCapabilityProfile["modes"][number]["resolutionDurations"] = [
    { resolution: "480p", durationsSec },
    { resolution: "720p", durationsSec },
  ];
  if (options.with1080p) {
    entries.push({ resolution: "1080p", durationsSec });
  }
  return entries;
}

/** 造 text 模式：固定画幅、480p/720p/1080p 三档，音频可选。 */
function seedanceTextMode(durationsSec: number[]): GenerationCapabilityProfile["modes"][number] {
  return {
    mode: "text",
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    inputs: [],
    maxMixedInputs: 0,
    aspect: { kind: "fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    resolutionDurations: seedanceResolutionDurations(durationsSec, { with1080p: true }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/** 造 first／first_last 帧模式：画幅自适应或固定，1080p 可声明，音频可选。 */
function seedanceFrameMode(
  mode: "first" | "first_last",
  durationsSec: number[],
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "first"
      ? [{ role: "first_frame" as const, min: 1, max: 1 }]
      : [
          { role: "first_frame" as const, min: 1, max: 1 },
          { role: "last_frame" as const, min: 1, max: 1 },
        ];
  return {
    mode,
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "first" ? 1 : 2,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    resolutionDurations: seedanceResolutionDurations(durationsSec, { with1080p: true }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/**
 * Seedance 2.0 参考模式：保守沿用 builtin 的 `maxReferenceImages=1`，只声明参考图角色；
 * 2.0 的视频/音频参考未核实，canary 复核。
 */
function seedance20ReferenceMode(): GenerationCapabilityProfile["modes"][number] {
  return {
    mode: "reference",
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    // 保守沿用 builtin maxReferenceImages=1；2.0 的多模态视频/音频参考未验证，
    // 不声明对应 input role，canary 复核。
    inputs: [{ role: "reference_image", min: 1, max: 1 }],
    maxMixedInputs: 1,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    // reference 不声明 1080p：官方「1080p 不支持参考图场景」。
    resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_0_DURATIONS_SEC, {
      with1080p: false,
    }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/**
 * Seedance 2.5 参考模式：30 图 / 10 视频 / 10 音频、混合总计 50；上限与 builtin、
 * `ARK_BASELINE` 同源，账号差异未核实，canary 复核。
 */
function seedance25ReferenceMode(): GenerationCapabilityProfile["modes"][number] {
  return {
    mode: "reference",
    endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
    // 官方 Seedance 2.5 参考上限：30 图 / 10 视频 / 10 音频 / 混合总 50（与
    // builtin 及 ARK_BASELINE 同源），canary 复核账号差异。
    inputs: [
      { role: "reference_image", min: 0, max: 30 },
      { role: "reference_video", min: 0, max: 10 },
      { role: "reference_audio", min: 0, max: 10 },
    ],
    maxMixedInputs: 50,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDANCE_ASPECT_RATIOS] },
    // reference 不声明 1080p：官方「1080p 不支持参考图场景」。
    resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_5_DURATIONS_SEC, {
      with1080p: false,
    }),
    audioOutput: "optional",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/**
 * Seedance 2.5 的 edit/extend 两个模式。时长范围只是输出包络上限：实际时长跟随源视频
 * （官方 `duration=-1` 自动），由编译层覆写，见 `ARK_BASELINE` 与 `vendorVideo.ts` 的
 * `validateVendorVideoParams`。
 */
function seedance25EditModes(): GenerationCapabilityProfile["modes"] {
  return [
    {
      mode: "edit",
      endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
      inputs: [{ role: "edit_target", min: 1, max: 1 }],
      maxMixedInputs: 1,
      // edit/extend 输出画幅与时长跟随源视频（官方 duration=-1 自动），capability
      // schema 暂无法表达 auto：此处时长范围仅是输出包络上限，实际由编译层覆写
      // （见 ARK_BASELINE 与 vendorVideo 的 validateVendorVideoParams），canary 复核。
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_5_DURATIONS_SEC, {
        with1080p: false,
      }),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
    {
      mode: "extend",
      endpoint: VOLCENGINE_ARK_VIDEO_ENDPOINT,
      inputs: [
        { role: "edit_target", min: 0, max: 1 },
        { role: "reference_video", min: 0, max: 1 },
      ],
      maxMixedInputs: 1,
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: seedanceResolutionDurations(SEEDANCE_2_5_DURATIONS_SEC, {
        with1080p: false,
      }),
      audioOutput: "optional",
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
  ];
}

/**
 * Seedance 2.0 profile：480p/720p（参考模式不给 1080p）、整秒 4–15 s，模式为
 * text/first/first_last/reference；edit/extend 未声明。
 * 契约证据：`__tests__/seedanceProfiles.test.ts`（含「2.0 上没有 edit/extend」）与
 * `__tests__/generationContractMatrix.test.ts` 的 15s/16s 分界断言。
 */
export const SEEDANCE_2_0_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: SEEDANCE_GENERATION_PROVIDER_ID,
    modelName: SEEDANCE_2_0_MODEL,
    profileVersion: "2026-09-seedance-2-0",
    modality: "video",
    channel: SEEDANCE_ARK_CHANNEL,
    responseContract: VOLCENGINE_ARK_VIDEO_RESPONSE_CONTRACT,
    modes: [
      seedanceTextMode(SEEDANCE_2_0_DURATIONS_SEC),
      seedanceFrameMode("first", SEEDANCE_2_0_DURATIONS_SEC),
      seedanceFrameMode("first_last", SEEDANCE_2_0_DURATIONS_SEC),
      seedance20ReferenceMode(),
    ],
  });

/**
 * Seedance 2.5 profile：480p/720p、整秒 4–30 s，text/first/first_last/reference 外
 * 增加 edit/extend（参考模式不给 1080p）。
 * 契约证据：`__tests__/seedanceProfiles.test.ts`、`__tests__/seedance.multimodal.test.ts`
 * 与 `__tests__/generationContractMatrix.test.ts` 的 30s/31s 分界与 edit 源片区分断言。
 */
export const SEEDANCE_2_5_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: SEEDANCE_GENERATION_PROVIDER_ID,
    modelName: SEEDANCE_2_5_MODEL,
    profileVersion: "2026-09-seedance-2-5",
    modality: "video",
    channel: SEEDANCE_ARK_CHANNEL,
    responseContract: VOLCENGINE_ARK_VIDEO_RESPONSE_CONTRACT,
    modes: [
      seedanceTextMode(SEEDANCE_2_5_DURATIONS_SEC),
      seedanceFrameMode("first", SEEDANCE_2_5_DURATIONS_SEC),
      seedanceFrameMode("first_last", SEEDANCE_2_5_DURATIONS_SEC),
      seedance25ReferenceMode(),
      ...seedance25EditModes(),
    ],
  });

/** Seedance 2.x 全部 profile，注册给 resolver 使用（1.5 Pro 另行声明）。 */
export const SEEDANCE_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  SEEDANCE_2_0_GENERATION_PROFILE,
  SEEDANCE_2_5_GENERATION_PROFILE,
];

// ── Kling（可灵）统一契约组合能力 profile（20261003 视频接入可灵）──────────────
//
// 官方契约 2026-10-03 对 kling.ai/document-api 各端点页核实（鉴权页、
// text-to-video/image-to-video × 3.0-omni/3.0-turbo/2.6/2.5-turbo、统一查询页）：
// - 鉴权 `Authorization: Bearer {API Key}`，基础地址 api-singapore.klingai.com（鉴权页
//   明确从 api.klingai.com 切换）；JWT access/secret 双密钥只用于 legacy /v1 接口，不走。
// - 提交按模式分路径：text → /text-to-video/{model}（顶层 prompt + settings.aspect_ratio），
//   first/first_last → /image-to-video/{model}（contents[]，首帧必填末帧可选，官方明确
//   不支持只给尾帧）。图生端点页没有 aspect_ratio 参数 → input_derived。
// - 查询统一 GET /tasks?task_ids={id} → data[]，status submitted/processing/succeeded/failed，
//   产物在 outputs[] 中 type=video 的 url。
// - 档位（各端点页枚举值）：kling-3.0 与 kling-3.0-turbo 时长 3–15 整秒，其余 5/10；
//   4K 仅 kling-3.0（t2v/i2v 端点页都列出）；aspect_ratio 三档 16:9/9:16/1:1（仅文生）。
// - audio native/off：kling-3.0 与 kling-2.6 的端点页列出该参数，turbo 两型号没有。
//   kling-2.6 官方注明 audio=native 只支持 1080p、首尾帧同出也只支持 1080p——本 schema
//   无法表达音频×分辨率的交叉约束，保守声明 audioOutput none，canary 复核后再放开。
// - multi_shot 只有 kling-3.0 支持；创作管线单请求单镜头，transport 层固定发 false。
// - O1（/omni-video/kling-o1）、多元素、动作控制、Avatar、音频生成不在本次接入范围。
// - 全部档位取自公开端点页，未用真实凭据验证账号侧接受值，canary 复核。

/** 生成侧 provider id（与 builtin 的 provider id 一致）。 */
export const KLING_GENERATION_PROVIDER_ID = "kling";
/** 传输层通道名，对应可灵新统一 API。 */
export const KLING_UNIFIED_CHANNEL = "kling_unified";
/** 统一查询契约的响应契约名。 */
export const KLING_VIDEO_RESPONSE_CONTRACT = "kling_video_unified";

/** 文生模式端点：`{model}` 为 builtin 的 wire id（如 kling-3.0-turbo）。 */
export const klingText2VideoEndpoint = (model: string) => `/text-to-video/${model}`;
/** 图生模式端点（首帧必填、末帧可选；无 aspect_ratio 参数）。 */
export const klingImage2VideoEndpoint = (model: string) => `/image-to-video/${model}`;

/** 可灵官方三档画幅（仅文生端点可指定；图生输出跟随输入帧）。 */
const KLING_ASPECT_RATIOS = ["16:9", "9:16", "1:1"] as const;
/** kling-3.0 / kling-3.0-turbo 的整秒时长 3–15。 */
const KLING_LONG_DURATIONS_SEC = Array.from({ length: 13 }, (_, index) => index + 3); // 3..15
/** kling-2.6 / kling-2.5-turbo 的时长枚举。 */
const KLING_SHORT_DURATIONS_SEC = [5, 10];

interface KlingModelSpec {
  modelName: string;
  durationsSec: number[];
  resolutions: string[];
  /** 端点页 settings 列出 audio 参数（native/off）。profile 是否声明 optional 见模块注释。 */
  audio: boolean;
}

const KLING_MODEL_SPECS: readonly KlingModelSpec[] = [
  {
    modelName: "kling-3.0",
    durationsSec: KLING_LONG_DURATIONS_SEC,
    resolutions: ["720p", "1080p", "4k"],
    audio: true,
  },
  {
    modelName: "kling-3.0-turbo",
    durationsSec: KLING_LONG_DURATIONS_SEC,
    resolutions: ["720p", "1080p"],
    audio: false,
  },
  {
    modelName: "kling-2.6",
    durationsSec: KLING_SHORT_DURATIONS_SEC,
    resolutions: ["720p", "1080p"],
    // audio=native 与 1080p 强耦合（且首尾帧同出仅 1080p），保守声明 none，canary 复核。
    audio: false,
  },
  {
    modelName: "kling-2.5-turbo",
    durationsSec: KLING_SHORT_DURATIONS_SEC,
    resolutions: ["720p", "1080p"],
    audio: false,
  },
];

function klingResolutionDurations(spec: KlingModelSpec) {
  return spec.resolutions.map((resolution) => ({
    resolution,
    durationsSec: spec.durationsSec,
  }));
}

/**
 * 可灵三模式的声明：text→/text-to-video、first→/image-to-video、first_last→/image-to-video。
 * first/first_last 的画幅跟随输入帧（官方图生端点无 aspect_ratio 参数）。
 */
function klingModes(spec: KlingModelSpec): GenerationCapabilityProfile["modes"] {
  const audioOutput: GenerationCapabilityProfile["modes"][number]["audioOutput"] = spec.audio
    ? "optional"
    : "none";
  return [
    {
      mode: "text",
      endpoint: klingText2VideoEndpoint(spec.modelName),
      inputs: [],
      maxMixedInputs: 0,
      aspect: { kind: "fixed", values: [...KLING_ASPECT_RATIOS] },
      resolutionDurations: klingResolutionDurations(spec),
      audioOutput,
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
    {
      mode: "first",
      endpoint: klingImage2VideoEndpoint(spec.modelName),
      inputs: [{ role: "first_frame", min: 1, max: 1 }],
      maxMixedInputs: 1,
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: klingResolutionDurations(spec),
      audioOutput,
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
    {
      mode: "first_last",
      endpoint: klingImage2VideoEndpoint(spec.modelName),
      inputs: [
        { role: "first_frame", min: 1, max: 1 },
        { role: "last_frame", min: 1, max: 1 },
      ],
      maxMixedInputs: 2,
      aspect: { kind: "input_derived", values: [] },
      resolutionDurations: klingResolutionDurations(spec),
      audioOutput,
      frameRatePolicies: ["provider_native"],
      economyMode: false,
    },
  ];
}

/** 按型号规格造一个可灵 profile；同型号的三个模式共用同一份档位表。 */
function klingProfile(spec: KlingModelSpec): GenerationCapabilityProfile {
  return GenerationCapabilityProfileSchema.parse({
    providerId: KLING_GENERATION_PROVIDER_ID,
    modelName: spec.modelName,
    profileVersion: "2026-10-kling-unified",
    modality: "video",
    channel: KLING_UNIFIED_CHANNEL,
    responseContract: KLING_VIDEO_RESPONSE_CONTRACT,
    modes: klingModes(spec),
  });
}

/**
 * 可灵全部 profile，注册给 resolver 使用；wire id 与 builtin 的小写连字符一致。
 * 账号/地区侧的实际接受值未用真实凭据验证（未核实），canary 复核。
 * 契约证据：`__tests__/vendorVideo.kling.test.ts` 的 golden body 与轮询矩阵。
 */
export const KLING_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] =
  KLING_MODEL_SPECS.map(klingProfile);

// ---------------------------------------------------------------------------
// Volcengine Ark Doubao Seedream — cloud image generation profiles
// ---------------------------------------------------------------------------
//
// 2026-09-26: the creation-home composer's image modality only ever listed the
// local ComfyUI image workflow. These profiles register the Ark Seedream
// models (the same `doubao-seedream` builtin definition, `openai_image`
// transport) so a connected personal Ark key serves the creation home exactly
// like the legacy project pages already do via `dispatchJob` → runOpenAiImage.
//
// Honesty rules mirrored from the local image profile: the composer's fixed
// ratios are REALLY sent (dispatch computes Ark's explicit `size` pixel pair
// from aspect + tier), and the tier list is exactly what the model declares
// (Flash tops at 2K, the rest at 4K) — a tier label never promises pixels the
// endpoint does not produce.

export const DOUBAO_SEEDREAM_GENERATION_PROVIDER_ID = "doubao-seedream";
const SEEDREAM_IMAGE_CHANNEL = "ark_openai_image";
const SEEDREAM_IMAGE_ENDPOINT = "https://ark.cn-beijing.volces.com/api/v3/images/generations";
const SEEDREAM_IMAGE_RESPONSE_CONTRACT = "openai_image_sync";

/** Ark Seedream 4.0+ accepts up to 10 reference images on /images/generations. */
const SEEDREAM_MAX_REFERENCE_IMAGES = 10;

const SEEDREAM_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "3:4",
  "16:9",
  "4:3",
  "9:16",
  "2:3",
  "3:2",
  "21:9",
] as const;

const SEEDREAM_IMAGE_TIERS_4K = [
  { resolution: "1K", durationsSec: [1] },
  { resolution: "2K", durationsSec: [1] },
  { resolution: "4K", durationsSec: [1] },
];
/** Seedream 5.0 Flash declares 1K/2K only (no 4K tier). */
const SEEDREAM_IMAGE_TIERS_2K = SEEDREAM_IMAGE_TIERS_4K.slice(0, 2);

function seedreamImageMode(
  mode: "text" | "first" | "reference",
  tiers: readonly { resolution: string; durationsSec: number[] }[],
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "text"
      ? []
      : mode === "first"
        ? [{ role: "first_frame" as const, min: 0, max: 1 }]
        : [{ role: "reference_image" as const, min: 1, max: SEEDREAM_MAX_REFERENCE_IMAGES }];
  return {
    mode,
    endpoint: SEEDREAM_IMAGE_ENDPOINT,
    inputs,
    maxMixedInputs: mode === "reference" ? SEEDREAM_MAX_REFERENCE_IMAGES : 1,
    aspect: { kind: "adaptive_or_fixed", values: [...SEEDREAM_IMAGE_ASPECT_RATIOS] },
    resolutionDurations: tiers.map((tier) => ({ ...tier, durationsSec: [1] })),
    audioOutput: "none",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

function seedreamProfile(
  modelName: string,
  tiers: readonly { resolution: string; durationsSec: number[] }[],
): GenerationCapabilityProfile {
  return GenerationCapabilityProfileSchema.parse({
    providerId: DOUBAO_SEEDREAM_GENERATION_PROVIDER_ID,
    modelName,
    profileVersion: "2026-09-seedream-image-v1",
    modality: "image",
    channel: SEEDREAM_IMAGE_CHANNEL,
    responseContract: SEEDREAM_IMAGE_RESPONSE_CONTRACT,
    modes: [
      seedreamImageMode("text", tiers),
      seedreamImageMode("first", tiers),
      seedreamImageMode("reference", tiers),
    ],
  });
}

/**
 * One profile per declared builtin model (the recipe pins a concrete
 * (providerId, modelName) — resolveJobProviderForOwner matches the frozen
 * model name against the enabled connection's declared models).
 */
export const DOUBAO_SEEDREAM_5_0_PRO_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-5-0-pro-260628",
  SEEDREAM_IMAGE_TIERS_4K,
);
export const DOUBAO_SEEDREAM_5_0_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-5-0-260128",
  SEEDREAM_IMAGE_TIERS_4K,
);
export const DOUBAO_SEEDREAM_5_0_FLASH_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-5-0-flash-260915",
  SEEDREAM_IMAGE_TIERS_2K,
);
export const DOUBAO_SEEDREAM_4_5_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-4-5-251128",
  SEEDREAM_IMAGE_TIERS_4K,
);
export const DOUBAO_SEEDREAM_4_0_GENERATION_PROFILE = seedreamProfile(
  "doubao-seedream-4-0-250828",
  SEEDREAM_IMAGE_TIERS_4K,
);

/** All Doubao Seedream generation profiles for the creation-home resolver registry. */
export const DOUBAO_SEEDREAM_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  DOUBAO_SEEDREAM_5_0_PRO_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_5_0_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_5_0_FLASH_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_4_5_GENERATION_PROFILE,
  DOUBAO_SEEDREAM_4_0_GENERATION_PROFILE,
];

// ── 本地 ComfyUI（MiniMax H3 Config A）创建页生成 profile ──────────────────────
//
// History: 2026-09-13 创建页此前只提供上面三个云厂商 profile，而它们都没有可用的连接配置，
// 导致每次图片/视频提交都以 capability_conflict 或 provider_unavailable 失败。这里是老项目
// 生产页已经在用的同一个本地 ComfyUI 部署（经 `resolveJobProvider` + `dispatchJob` 派发，
// 见 apps/web/src/lib/server/workers.ts）——不是新传输层，也不是上面那套未完成的
// `comfyui_local` 准入脚手架（那是另一个在建特性：真实节点/工作流探针门禁，此处不动它）。
//
// `modelName` 故意带 `:<comfyApiFileId>` 后缀（沿用 `model_bindings` 的既有约定，见
// workers.ts 的 `parseModelSelection`），让冻结的 attempt 钉住一个确切注册的 ComfyUI 工作流，
// 而不是「最近上传的同类工作流」这种含糊回退。若工作流在 Settings → ComfyUI 重新注册，
// 其 id 会变，这些常量必须同步更新（与 model_bindings 同样的注意事项）。

/** 生成侧 provider id。 */
export const COMFYUI_GENERATION_PROVIDER_ID = "comfyui";
/** 传输层通道名，标识「本地 ComfyUI 工作流派发」。 */
const COMFYUI_LOCAL_CHANNEL = "local_comfyui_workflow";
/** 本地端点占位符：不经过 HTTP，由本地派发器按工作流 id 执行。 */
const COMFYUI_LOCAL_ENDPOINT = "local://comfyui/workflow";
/** 本地派发的响应契约名。 */
const COMFYUI_LOCAL_RESPONSE_CONTRACT = "comfyui_local_dispatch";

/**
 * 部署使用的规范 ComfyUI 工作流（2026-09-24，Tailscale H3 服务器上的 Config A，见
 * packages/providers/comfy-workflows/README.md）。文件按在服务器上校验过的字节原样提交；
 * 工作流 id 是内容寻址的（`comfyWorkflowStableId(kind, name, json)`），所以在任何
 * MarkArtLand 实例上按这些文件名注册同样的文件，就得到下面钉住的那些 id。
 */
export const COMFYUI_LOCAL_WORKFLOW_FILES = [
  {
    key: "image",
    kind: "image",
    name: "MiniMax H3 Config A · 文生图",
    file: "h3-configA-t2i-api.json",
  },
  {
    key: "h3ConfigAT2v",
    kind: "video",
    name: "MiniMax H3 Config A · 文生视频",
    file: "h3-configA-t2v-api.json",
  },
  {
    key: "h3ConfigAI2v",
    kind: "video",
    name: "MiniMax H3 Config A · 图生视频",
    file: "h3-configA-i2v-api.json",
  },
  {
    key: "h3ConfigARef2va",
    kind: "video",
    name: "MiniMax H3 Config A · 多参考",
    file: "h3-configA-ref2va-api.json",
  },
  {
    key: "studioImageT2i",
    kind: "image",
    name: "Qwen-Image Studio · 文生图",
    file: "studio_image_t2i_qwenimage21.json",
  },
  {
    key: "studioImageRef1",
    kind: "image",
    name: "Qwen-Image Studio · 单参考",
    file: "studio_image_ref1_qwenimage21.json",
  },
  {
    key: "studioImageRef2",
    kind: "image",
    name: "Qwen-Image Studio · 双参考",
    file: "studio_image_ref2_qwenimage21.json",
  },
  {
    key: "studioImageCompose1",
    kind: "image",
    name: "Qwen-Image Studio · 单参考合成",
    file: "studio_image_compose1_qwen21.json",
  },
  {
    key: "studioImageCompose2",
    kind: "image",
    name: "Qwen-Image Studio · 双参考合成",
    file: "studio_image_compose2_qwen21.json",
  },
  {
    key: "studioVideoT2v",
    kind: "video",
    name: "MiniMax H3 Studio · 文生视频",
    file: "studio_video_t2v_h3.json",
  },
  {
    key: "studioVideoI2v",
    kind: "video",
    name: "MiniMax H3 Studio · 图生视频",
    file: "studio_video_i2v_h3.json",
  },
  {
    key: "studioVideoFl2v",
    kind: "video",
    name: "MiniMax H3 Studio · 首尾帧",
    file: "studio_video_fl2v_h3.json",
  },
  {
    key: "studioVideoLipsync",
    kind: "video",
    name: "MiniMax H3 Studio · 口型配音",
    file: "studio_video_lipsync_h3.json",
  },
] as const;

/**
 * 本部署钉住的 `comfy_api_files` id，与上面的清单一一对应。
 * 契约证据：`apps/web/src/lib/server/creationGenerationRegistry.test.ts`
 * 逐个对已提交的工作流文件算 `comfyWorkflowStableId`，断言等于这里的值。
 */
export const COMFYUI_LOCAL_WORKFLOW_IDS = {
  image: "cwf_9f4be9f18d185bba",
  h3ConfigAT2v: "cwf_9dd4d011930123fe",
  h3ConfigAI2v: "cwf_ac71479c7b68ba6c",
  h3ConfigARef2va: "cwf_bedf35b0276603a7",
  studioImageT2i: "cwf_f817693253ecf259",
  studioImageRef1: "cwf_297fca0714da74cd",
  studioImageRef2: "cwf_6c44ccc51663012c",
  studioImageCompose1: "cwf_50900a49414c98f5",
  studioImageCompose2: "cwf_8cc44a891add198f",
  studioVideoT2v: "cwf_e50510508dc7e55e",
  studioVideoI2v: "cwf_1581cded21e80cd9",
  studioVideoFl2v: "cwf_9e5a1c497185d1bb",
  studioVideoLipsync: "cwf_85a4295c9b6302f1",
} as const;

/**
 * 图片模态没有时长轴——每个分辨率条目仍带一个结构上合法、功能上不用的时长。图片来自
 * H3 Config A 的文生图图（生成 5 帧取第 0 帧，见 packages/providers/comfy-workflows/README.md），
 * 所以档位就是 H3 自己的：480P 快速预览、768P 原生（约 1 MP 的训练面积封顶，再大的请求会被
 * 静默按 768P 渲染，所以不设「2K」图片档）。
 */
const COMFYUI_IMAGE_ASPECT_RATIOS = [
  "1:1",
  "3:4",
  "16:9",
  "4:3",
  "9:16",
  "2:3",
  "3:2",
  "21:9",
] as const;
const COMFYUI_IMAGE_RESOLUTION_DURATIONS = [
  { resolution: "1.5K", durationsSec: [1] },
  { resolution: "2K", durationsSec: [1] },
  { resolution: "4K", durationsSec: [1] },
];

/** 造图片模式：`text` 无输入，`first`／`last` 各可带一张帧图（0..1，可选）。 */
function comfyuiImageMode(
  mode: "text" | "first" | "last",
): GenerationCapabilityProfile["modes"][number] {
  const inputs =
    mode === "text"
      ? []
      : mode === "first"
        ? [{ role: "first_frame" as const, min: 0, max: 1 }]
        : [{ role: "last_frame" as const, min: 0, max: 1 }];
  return {
    mode,
    endpoint: COMFYUI_LOCAL_ENDPOINT,
    inputs,
    maxMixedInputs: 1,
    aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
    resolutionDurations: COMFYUI_IMAGE_RESOLUTION_DURATIONS,
    audioOutput: "none",
    frameRatePolicies: ["provider_native"],
    economyMode: false,
  };
}

/**
 * 本地 ComfyUI 图片 profile——文生图，可选首/尾帧条件；音频恒无。
 * **2026-10-06 起只服务已冻结请求的 derive/重试解析，不再进入新任务目录**
 * （`COMFYUI_LEGACY_GENERATION_PROFILES`）：它钉住的 Config A 文生图工作流依赖
 * MiniMax H3 自定义节点，而 2026-10-05 起的 8191 网关把 image 类工作流路由到
 * Qwen-Image 后端（未装 H3 节点），新提交一律 400 `missing_node_type`。新任务
 * 图片档由 studio t2i 承担；本条目保留在提交/派生注册表里，旧冻结请求的重试
 * 仍按钉住的 modelName 解析到原工作流。契约证据：组合合法性由
 * `apps/web/src/components/generation/creationCatalogModel.test.ts`
 * 与 `apps/web/src/lib/server/creationGenerationRegistry.test.ts` 间接覆盖；本条目自身的
 * 画幅/分辨率矩阵没有专门契约测试，属未核实。
 */
export const COMFYUI_IMAGE_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-image:${COMFYUI_LOCAL_WORKFLOW_IDS.image}`,
    profileVersion: "2026-09-comfyui-image-h3t2i",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [comfyuiImageMode("text"), comfyuiImageMode("first"), comfyuiImageMode("last")],
  });

/** H3 Config A 可选时长，单位秒，整秒 4–15（与云端 H3 同一套）。 */
const H3_CONFIG_A_DURATIONS_SEC = Array.from({ length: 12 }, (_, index) => index + 4); // 4..15
// 本地 H3 按训练像素面积渲染（768×1344，见 comfy.ts 的 H3_MAX_PIXELS；`fitDimensions`
// 会把更大的请求缩回去）：
// - 480P：真正更小的渲染——快速预览档；
// - 768P：原生档；
// - 2K：原生渲染 + ffmpeg 超分到真正的 1440p 短边
//   （apps/web/src/lib/server/creationHdUpscale.ts）。原生 2K 需要
//   Context-IR → 768P → Regenerate-2K 流水线，尚未部署；创建页把这一档标为
//   「768P 生成 + 超分」，避免被误认成原生 2K。
const H3_CONFIG_A_RESOLUTION_DURATIONS = [
  { resolution: "480P", durationsSec: H3_CONFIG_A_DURATIONS_SEC },
  { resolution: "768P", durationsSec: H3_CONFIG_A_DURATIONS_SEC },
  { resolution: "2K", durationsSec: H3_CONFIG_A_DURATIONS_SEC },
];
// H3 一次渲染同时出音频与画面（原生能力，不是可选附件）——
// 见 apps/web/src/lib/server/comfyAdapt.ts 的 `isNativeAudioVideoOperation`。
const H3_CONFIG_A_AUDIO_OUTPUT = "always" as const;

/**
 * MiniMax H3 Config A 文生视频（独立图，没有首帧输入）。
 * **2026-10-06 起只服务已冻结请求的 derive/重试解析，不再进入新任务目录**
 * （{@link COMFYUI_LEGACY_GENERATION_PROFILES}）：三张 Config A 视频图都靠
 * `MiniMaxH3HybridLoader` 自定义节点把 UNET/CLIP/VAE 拼成模型链，而该节点在
 * 2026-10-05 studio 布局后已从 8191 网关所有后端（含 H3 视频后端）移除——网关
 * `/object_info` 里查不到它，新提交一律 400 `missing_node_type`。新任务视频档由
 * studio 图承担（`studio_video_*_h3.json` 用标准 UNETLoader/CLIPLoader/VAELoader
 * 取代混合加载器）。本条目保留在提交/派生注册表里，旧冻结请求的重试仍按钉住的
 * modelName 解析到原工作流。
 */
export const COMFYUI_H3_CONFIG_A_T2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-configa-t2v:${COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAT2v}`,
    profileVersion: "2026-09-comfyui-h3-configa-t2v",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "text",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [],
        maxMixedInputs: 0,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: H3_CONFIG_A_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * MiniMax H3 Config A 图生视频，吃一张首帧。纯文本草稿走上面那张专用 t2v 图：
 * 这张图的 LoadImage 必须有帧。
 * 三张 H3 图共用同一套时长/分辨率/音频声明；本条目自身的矩阵没有专门契约测试，
 * 属未核实（消费方测试见 `apps/web/src/components/generation/creationCatalogModel.test.ts`）。
 *
 * **2026-10-06 起只服务已冻结请求的 derive/重试解析，不再进入新任务目录**——与
 * {@link COMFYUI_H3_CONFIG_A_T2V_GENERATION_PROFILE} 同因：依赖已从网关移除的
 * `MiniMaxH3HybridLoader` 节点。新任务首帧图生视频由 studio i2v 图承担。
 */
export const COMFYUI_H3_CONFIG_A_I2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-configa-i2v:${COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigAI2v}`,
    profileVersion: "2026-09-comfyui-h3-configa-i2v-v3",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "first",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "first_frame", min: 1, max: 1 }],
        maxMixedInputs: 1,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: H3_CONFIG_A_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * MiniMax H3 Config A 多参考：最多 9 张身份/风格参考图。
 * **2026-10-06 起只服务已冻结请求的 derive/重试解析，不再进入新任务目录**——与
 * {@link COMFYUI_H3_CONFIG_A_T2V_GENERATION_PROFILE} 同因（依赖已从网关移除的
 * `MiniMaxH3HybridLoader`）。studio 图集没有多参考位，新任务视频暂不提供
 * `reference` 模式；需要锁身份时先出参考图再用 studio i2v 走首帧。
 */
export const COMFYUI_H3_CONFIG_A_REF2VA_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-configa-ref2va:${COMFYUI_LOCAL_WORKFLOW_IDS.h3ConfigARef2va}`,
    profileVersion: "2026-09-comfyui-h3-configa-ref2va-v3",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "reference",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "reference_image", min: 1, max: 9 }],
        maxMixedInputs: 9,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: H3_CONFIG_A_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

// ── studio ComfyUI（2026-10-05 RTX 6000D studio 布局）创建页生成 profile ──────
//
// 图片 = Qwen-Image 2.1（t2i 带 CLIP 负向、ref1 单参考图锁身份）；视频 = MiniMax H3
// studio 模型链（fused refdelta turbo8 基座，BasicGuider + SigmaShift，无负向提示词）。
// 模板 provenance 见 packages/providers/comfy-workflows/README.md：按 2026-10-05 服务器
// 上已成功执行的网关图恢复，注入端会在提交时覆盖全部执行期值（提示词/种子/尺寸/时长/参考）。

/** studio 图片与 Config A 图片共用同一档位梯（1.5K 起步，时长轴结构性必填但功能不用）。 */
const COMFYUI_STUDIO_IMAGE_RESOLUTION_DURATIONS = [
  { resolution: "1.5K", durationsSec: [1] },
  { resolution: "2K", durationsSec: [1] },
  { resolution: "4K", durationsSec: [1] },
];

/**
 * Qwen-Image 2.1 studio 文生图：只有 text 模式（图上没有参考位）；负向提示词经
 * 模板自带的 Negative CLIP 节点生效（cfg 4）。
 */
export const COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-studio-image-t2i:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageT2i}`,
    profileVersion: "2026-10-comfyui-studio-image-t2i",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "text",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [],
        maxMixedInputs: 0,
        aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_IMAGE_RESOLUTION_DURATIONS,
        audioOutput: "none",
        frameRatePolicies: ["provider_native"],
        economyMode: false,
      },
    ],
  });

/**
 * Qwen-Image 2.1 studio 单参考图：ReferenceLatent 挂在正向条件上（cfg 1）。图的分析器
 * 没认出加性梯子（负向链没有对应 ReferenceLatent），参考位走经典 LoadImage 槽——
 * 参考图必填（min 1），不给模式声明 text，避免 0 参考提交静默复用模板烤图。
 */
export const COMFYUI_STUDIO_IMAGE_REF1_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-studio-image-ref1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef1}`,
    profileVersion: "2026-10-comfyui-studio-image-ref1",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "reference",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "reference_image", min: 1, max: 1 }],
        maxMixedInputs: 1,
        aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_IMAGE_RESOLUTION_DURATIONS,
        audioOutput: "none",
        frameRatePolicies: ["provider_native"],
        economyMode: false,
      },
    ],
  });

/**
 * Qwen-Image 2.1 studio 双参考图：与单参考同一条 ReferenceLatent 梯，多接一张 LoadImage，
 * 同样只用于「同一人物的变体」，不当按指令改图用。参考图必填（min 1）、至多 2 张。
 * 部署证据：2026-10-05 服务器 `/data/studio/workflows/` 原件，经 8191 网关实跑验收。
 */
export const COMFYUI_STUDIO_IMAGE_REF2_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-studio-image-ref2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageRef2}`,
    profileVersion: "2026-10-comfyui-studio-image-ref2",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "reference",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "reference_image", min: 1, max: 2 }],
        maxMixedInputs: 2,
        aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_IMAGE_RESOLUTION_DURATIONS,
        audioOutput: "none",
        frameRatePolicies: ["provider_native"],
        economyMode: false,
      },
    ],
  });

/**
 * Qwen-Image 2.1 studio 单参考合成：参考图经 `TextEncodeQwenImage21` 的视觉通道进入文本编码器，
 * 按提示词重新构图并保持人物身份。区别于 ref 档位（ReferenceLatent + cfg 1.0，只会复制 / 粘贴
 * 参考图，仅适合同一人物变体）。参考图必填（min 1）。
 * 部署证据：2026-10-07 经 8191 网关实跑，单参考设定板得到出租车后座单人镜头。
 */
export const COMFYUI_STUDIO_IMAGE_COMPOSE1_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-studio-image-compose1:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose1}`,
    profileVersion: "2026-10-comfyui-studio-image-compose1",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "reference",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "reference_image", min: 1, max: 1 }],
        maxMixedInputs: 1,
        aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_IMAGE_RESOLUTION_DURATIONS,
        audioOutput: "none",
        frameRatePolicies: ["provider_native"],
        economyMode: false,
      },
    ],
  });

/**
 * Qwen-Image 2.1 studio 双参考合成：同上，多接一张参考图（场景图 + 设定板，或两张设定板同框），
 * 参考图必填（min 1）、至多 2 张。区别于 ref2 档位只做同一人物变体。
 * 部署证据：2026-10-07 经 8191 网关实跑，场景图 + 设定板得到同一厂房空间里的人物镜头，
 * 两张设定板得到双人同框。
 */
export const COMFYUI_STUDIO_IMAGE_COMPOSE2_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-studio-image-compose2:${COMFYUI_LOCAL_WORKFLOW_IDS.studioImageCompose2}`,
    profileVersion: "2026-10-comfyui-studio-image-compose2",
    modality: "image",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "reference",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "reference_image", min: 1, max: 2 }],
        maxMixedInputs: 2,
        aspect: { kind: "adaptive_or_fixed", values: [...COMFYUI_IMAGE_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_IMAGE_RESOLUTION_DURATIONS,
        audioOutput: "none",
        frameRatePolicies: ["provider_native"],
        economyMode: false,
      },
    ],
  });

/**
 * studio H3 视频共用 Config A 的时长/分辨率/音频声明：同一个 24 fps 的 17k+5 帧网格
 * （124–362 帧），像素面积上限 768×1344，一次渲染同出画面与同期声。
 */
const COMFYUI_STUDIO_VIDEO_RESOLUTION_DURATIONS = H3_CONFIG_A_RESOLUTION_DURATIONS;

/** MiniMax H3 studio 文生视频（无参考输入）。 */
export const COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-studio-t2v:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoT2v}`,
    profileVersion: "2026-10-comfyui-studio-video-t2v",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "text",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [],
        maxMixedInputs: 0,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_VIDEO_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * MiniMax H3 studio 图生视频（首帧主力）；只声明 first——图上没有尾帧位，文本草稿
 * 走上面的专用 t2v 图。
 */
export const COMFYUI_STUDIO_VIDEO_I2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-studio-i2v:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoI2v}`,
    profileVersion: "2026-10-comfyui-studio-video-i2v",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "first",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "first_frame", min: 1, max: 1 }],
        maxMixedInputs: 1,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_VIDEO_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * MiniMax H3 studio 首尾帧：first 单独可用（尾帧边由注入端删除，图优雅退化成 i2v），
 * first_last 双帧都必填。
 */
export const COMFYUI_STUDIO_VIDEO_FL2V_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-studio-fl2v:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoFl2v}`,
    profileVersion: "2026-10-comfyui-studio-video-fl2v",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "first",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [{ role: "first_frame", min: 1, max: 1 }],
        maxMixedInputs: 1,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_VIDEO_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
      {
        mode: "first_last",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [
          { role: "first_frame", min: 1, max: 1 },
          { role: "last_frame", min: 1, max: 1 },
        ],
        maxMixedInputs: 2,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_VIDEO_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * MiniMax H3 studio 口型配音：首帧 + 驱动音轨（AddGuide 的 audio 边槽，注入端写进
 * 模板的 LoadAudio）。音轨必填——没有音轨的口型提交没有意义。
 */
export const COMFYUI_STUDIO_VIDEO_LIPSYNC_GENERATION_PROFILE: GenerationCapabilityProfile =
  GenerationCapabilityProfileSchema.parse({
    providerId: COMFYUI_GENERATION_PROVIDER_ID,
    modelName: `comfyui-minimax-h3-studio-lipsync:${COMFYUI_LOCAL_WORKFLOW_IDS.studioVideoLipsync}`,
    profileVersion: "2026-10-comfyui-studio-video-lipsync",
    modality: "video",
    channel: COMFYUI_LOCAL_CHANNEL,
    responseContract: COMFYUI_LOCAL_RESPONSE_CONTRACT,
    modes: [
      {
        mode: "first",
        endpoint: COMFYUI_LOCAL_ENDPOINT,
        inputs: [
          { role: "first_frame", min: 1, max: 1 },
          { role: "reference_audio", min: 1, max: 1 },
        ],
        maxMixedInputs: 2,
        aspect: { kind: "adaptive_or_fixed", values: [...MINIMAX_ASPECT_RATIOS] },
        resolutionDurations: COMFYUI_STUDIO_VIDEO_RESOLUTION_DURATIONS,
        audioOutput: H3_CONFIG_A_AUDIO_OUTPUT,
        frameRatePolicies: ["provider_native", "24fps"],
        economyMode: false,
      },
    ],
  });

/**
 * 本地 ComfyUI 新任务生成 profile，注册给创建页 resolver 使用——即 composer 目录会
 * 提供的候选。已冻结请求仍要可重试的旧画像在 {@link COMFYUI_LEGACY_GENERATION_PROFILES}
 * （二者拼成完整注册表，见 `apps/web/src/lib/server/creationGenerationRegistry.ts`）。
 * 契约证据：`apps/web/src/components/generation/creationCatalogModel.test.ts`（草稿合法性）、
 * `apps/web/src/lib/server/creationGenerationRegistry.test.ts`（工作流 id 与 profile 绑定）。
 *
 * **数组顺序有意义**：目录排序在同族同 rank 时保持声明顺序（`sortCatalog` 稳定排序），
 * 而 composer 的 `entryForMode` 取族里第一个支持当前模式的 profile。所以视频族的顺序
 * 必须让「该模式的主力图」排在前面——t2v 服务 text、i2v 服务 first、fl2v 服务 first_last；
 * fl2v 也声明了 first（只有首帧时优雅退化成 i2v），若排在 i2v 前，一张首帧图就会被钉到
 * 首尾帧工作流。新增 studio 图时按「越专用越靠前」插入。
 */
export const COMFYUI_LOCAL_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  COMFYUI_STUDIO_IMAGE_T2I_GENERATION_PROFILE,
  COMFYUI_STUDIO_IMAGE_REF1_GENERATION_PROFILE,
  COMFYUI_STUDIO_IMAGE_REF2_GENERATION_PROFILE,
  COMFYUI_STUDIO_IMAGE_COMPOSE1_GENERATION_PROFILE,
  COMFYUI_STUDIO_IMAGE_COMPOSE2_GENERATION_PROFILE,
  COMFYUI_STUDIO_VIDEO_T2V_GENERATION_PROFILE,
  COMFYUI_STUDIO_VIDEO_I2V_GENERATION_PROFILE,
  COMFYUI_STUDIO_VIDEO_FL2V_GENERATION_PROFILE,
  COMFYUI_STUDIO_VIDEO_LIPSYNC_GENERATION_PROFILE,
];

/**
 * 已下线、但仍要能解析已冻结请求的旧画像——**不进入新任务目录**，只拼进提交/派生的
 * 完整注册表（`CREATION_GENERATION_PROFILE_REGISTRY`），让旧冻结请求按钉住的
 * modelName 重试到原工作流。
 *
 * 全部 Config A 图（文生图 + 文生/图生/多参考视频）都在这里：它们的模型链靠
 * `MiniMaxH3HybridLoader` 自定义节点拼装，而该节点在 2026-10-05 studio 布局后已从
 * 8191 网关的**所有**后端移除（网关 `/object_info` 里查不到；image 后端换 Qwen-Image、
 * video 后端换标准 UNETLoader/CLIPLoader/VAELoader 链）。因此 Config A 的新提交一律
 * 400 `missing_node_type`，新任务一律走 studio 图；旧冻结请求的重试仍按钉住的 modelName
 * 解析到原工作流。退役依据见 packages/providers/comfy-workflows/README.md 的 studio 切换说明。
 */
export const COMFYUI_LEGACY_GENERATION_PROFILES: readonly GenerationCapabilityProfile[] = [
  COMFYUI_IMAGE_GENERATION_PROFILE,
  COMFYUI_H3_CONFIG_A_T2V_GENERATION_PROFILE,
  COMFYUI_H3_CONFIG_A_I2V_GENERATION_PROFILE,
  COMFYUI_H3_CONFIG_A_REF2VA_GENERATION_PROFILE,
];
