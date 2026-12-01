/**
 * 交付档位的唯一配置源：横屏 HD 与竖屏 HD 两个稳定档位的分辨率、安全区与规格绑定。
 *
 * 数据流：本模块 → `deliverySpecPolicy`（规格校验）、`deliveryReframe`（画幅重构）、
 * `deliveryQualityReadModel`（交付页读数）。
 * 不变量：`id` 与 `version` 会被写进交付门禁 run 并当作复用键，已发布的档位不得原地改规格；
 * 要改就走新档位或升 `version`。
 * 单位：`resolution` 单位 px；`safeArea` 是相对最终画幅的归一化比例，不是像素。
 * 边界：不做媒体探测，也不判断交付是否合格。
 */

import type { DeliverySpecProfile } from "./deliverySpecPolicy";

/** 交付画幅的取值域。它描述交付扇出，不是实验轴。 */
export const DELIVERY_ASPECT_RATIOS = ["16:9", "9:16"] as const;
export type DeliveryAspectRatio = (typeof DELIVERY_ASPECT_RATIOS)[number];

/** 原生生成仍是默认路径；重构只走显式的 `master_reframe`。 */
export const DELIVERY_MODES = ["native_generate", "master_reframe"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export type DeliveryProfileId = "delivery-landscape-hd" | "delivery-portrait-hd";

/** 目标画幅的像素尺寸。 */
export interface DeliveryFrameSize {
  /** 单位 px。 */
  width: number;
  /** 单位 px。 */
  height: number;
}

/** 归一化安全区内缩，后续重构方可在任意输出尺寸上重算像素安全区。 */
export interface DeliverySafeArea {
  /** 左内缩，取值 0～1，相对最终画幅宽度。 */
  left: number;
  /** 右内缩，取值 0～1，相对最终画幅宽度。 */
  right: number;
  /** 上内缩，取值 0～1，相对最终画幅高度。 */
  top: number;
  /** 下内缩，取值 0～1，相对最终画幅高度。 */
  bottom: number;
}

export interface DeliveryProfile {
  id: DeliveryProfileId;
  /** 规格版本；参与门禁复用键，规格一改必须升版本。 */
  version: "2";
  aspectRatio: DeliveryAspectRatio;
  resolution: DeliveryFrameSize;
  safeArea: DeliverySafeArea;
  /** 该交付目标唯一的媒体策略绑定。 */
  spec: DeliverySpecProfile;
}

/** 主片源质量判定：`unknown` 表示还没评估，不得当作可用。 */
export type MasterReframeQuality = "sufficient" | "insufficient" | "unknown";
/** 主片源的门禁状态，取值与交付门禁 run 的状态口径一致。 */
export type MasterReframeGateStatus = "pass" | "manual" | "unchecked" | "stale" | "fail";

export interface MasterReframeSource {
  quality: MasterReframeQuality;
  gateStatus: MasterReframeGateStatus;
}

export interface ResolveDeliveryProfileInput {
  profileId: string;
  /** 缺省即回退到遗留的原生生成路径。 */
  mode?: string | null;
  /** 只有显式 `master_reframe` 路径才需要。 */
  master?: MasterReframeSource | null;
}

export interface ResolvedDeliveryProfile {
  profile: DeliveryProfile;
  mode: DeliveryMode;
}

/** 视频必填：`h264`/`hevc`，两种都能过门禁。 */
const REQUIRED_VIDEO = { required: true, codecs: ["h264", "hevc"] } as const;
/**
 * 音频必填：`aac`，且只接受双声道，单声道交付不算通过。
 * v2 起加响度与真峰值（自评：−14 LUFS ± 1，沿用总线 −14 LUFS / −1.5 dBTP 的验收口径 D-326）。
 */
const REQUIRED_AUDIO = {
  required: true,
  codecs: ["aac"],
  channels: { min: 2, max: 2 },
  integratedLufs: { min: -15, max: -13 },
  truePeak: { max: -1 },
} as const;
/** 交付帧率：24 fps（H3 原生帧率，轨成片统一重采样到它）。 */
export const DELIVERY_FPS = { value: 24, tolerance: 0.01 } as const;
/** 字幕必填，并要求校验 cue 时序（非重叠、不超出时长）。 */
const REQUIRED_SUBTITLES = { required: true, validateCues: true } as const;

/** 横屏规格：分辨率 min 与 max 都是 1920×1080，即精确匹配、不接受缩放过的产物。 */
const LANDSCAPE_SPEC: DeliverySpecProfile = {
  id: "delivery-landscape-hd",
  version: "2",
  container: ["mp4", "mov"],
  video: {
    ...REQUIRED_VIDEO,
    resolution: { width: { min: 1920, max: 1920 }, height: { min: 1080, max: 1080 } },
    displayAspectRatio: { value: 16 / 9, tolerance: 0.001 },
    sampleAspectRatio: { value: 1, tolerance: 0.001 },
    framesPerSecond: DELIVERY_FPS,
  },
  audio: REQUIRED_AUDIO,
  subtitles: REQUIRED_SUBTITLES,
};

/** 竖屏规格：与横屏同口径，只是宽高互换；`displayAspectRatio` 容差 0.001 吸收编码取整误差。 */
const PORTRAIT_SPEC: DeliverySpecProfile = {
  id: "delivery-portrait-hd",
  version: "2",
  container: ["mp4", "mov"],
  video: {
    ...REQUIRED_VIDEO,
    resolution: { width: { min: 1080, max: 1080 }, height: { min: 1920, max: 1920 } },
    displayAspectRatio: { value: 9 / 16, tolerance: 0.001 },
    sampleAspectRatio: { value: 1, tolerance: 0.001 },
    framesPerSecond: DELIVERY_FPS,
  },
  audio: REQUIRED_AUDIO,
  subtitles: REQUIRED_SUBTITLES,
};

/**
 * 渠道目标写在这里，是为了不让导出、UI 与重构各自复制一份条件判断；
 * 安全区沿用各画幅既有的叠字边距（横屏四边 8%，竖屏上下 10%）。
 */
export const DELIVERY_PROFILES: Readonly<Record<DeliveryProfileId, DeliveryProfile>> = {
  "delivery-landscape-hd": {
    id: "delivery-landscape-hd",
    version: "2",
    aspectRatio: "16:9",
    resolution: { width: 1920, height: 1080 },
    safeArea: { left: 0.08, right: 0.08, top: 0.08, bottom: 0.08 },
    spec: LANDSCAPE_SPEC,
  },
  "delivery-portrait-hd": {
    id: "delivery-portrait-hd",
    version: "2",
    aspectRatio: "9:16",
    resolution: { width: 1080, height: 1920 },
    safeArea: { left: 0.08, right: 0.08, top: 0.1, bottom: 0.1 },
    spec: PORTRAIT_SPEC,
  },
};

/** 轨成片门禁的策略版本（D-502）；规格一改必须升版本，旧运行自然过期。 */
export const TRACK_MASTER_POLICY_VERSION = "track-master-v1";

/**
 * 轨成片规格（D-502）：交付画框精确、h264 / yuv420p、24 fps、SAR 1、且**不得有音轨**。
 * 轨成片是装配的中间件，声音只来自后期三层 stem，所以不设音频、字幕与响度规则。
 */
function trackMasterSpec(id: string, width: number, height: number): DeliverySpecProfile {
  return {
    id,
    version: TRACK_MASTER_POLICY_VERSION,
    container: ["mp4", "mov"],
    video: {
      required: true,
      codecs: ["h264"],
      pixelFormats: ["yuv420p"],
      resolution: { width: { min: width, max: width }, height: { min: height, max: height } },
      framesPerSecond: DELIVERY_FPS,
      sampleAspectRatio: { value: 1, tolerance: 0.001 },
    },
    audio: { forbidden: true },
  };
}

const TRACK_MASTER_SPECS: Readonly<Record<DeliveryAspectRatio, DeliverySpecProfile>> = {
  "9:16": trackMasterSpec("track-master-portrait", 1080, 1920),
  "16:9": trackMasterSpec("track-master-landscape", 1920, 1080),
};

/** 按交付画幅取轨成片规格；画幅取值域与交付档位同源，不存在「未知画幅」。 */
export function trackMasterSpecForAspect(aspect: DeliveryAspectRatio): DeliverySpecProfile {
  return TRACK_MASTER_SPECS[aspect];
}

function isDeliveryMode(value: string): value is DeliveryMode {
  return (DELIVERY_MODES as readonly string[]).includes(value);
}

/** `id` 只认 `DELIVERY_PROFILES` 自己的键，用 `Object.hasOwn` 挡掉原型链上的属性名。 */
function isDeliveryProfileId(value: string): value is DeliveryProfileId {
  return Object.hasOwn(DELIVERY_PROFILES, value);
}

/** 档位配置的唯一 owner；未知 id 抛错而不是回退默认档位。 */
export function deliveryProfile(profileId: string): DeliveryProfile {
  if (!isDeliveryProfileId(profileId)) throw new Error("delivery_profile_unknown");
  return DELIVERY_PROFILES[profileId];
}

/** 按画幅找交付目标；非交付画幅（例如 1:1）返回 null，由调用方决定怎么处理。 */
export function deliveryProfileForAspect(aspectRatio: string): DeliveryProfile | null {
  return (
    Object.values(DELIVERY_PROFILES).find((profile) => profile.aspectRatio === aspectRatio) ?? null
  );
}

/**
 * 解析档位与模式。缺省模式保持遗留的原生生成；显式重构时主片源必须已判为
 * `sufficient` 且门禁状态不是 `fail`，否则宁可抛错也不降级。
 */
export function resolveDeliveryProfile(
  input: ResolveDeliveryProfileInput,
): ResolvedDeliveryProfile {
  const profile = deliveryProfile(input.profileId);
  const mode = input.mode ?? "native_generate";
  if (!isDeliveryMode(mode)) throw new Error("delivery_mode_invalid");
  if (mode === "master_reframe") {
    if (!input.master || input.master.quality !== "sufficient") {
      throw new Error("delivery_master_quality_insufficient");
    }
    if (input.master.gateStatus === "fail") throw new Error("delivery_master_gate_failed");
  }
  return { profile, mode };
}
