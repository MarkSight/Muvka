/**
 * 项目基础字段与宣传目的的共享契约，供创建、保存及生成策略共同使用。
 */
import { z } from "zod";
import { Locale } from "./enums.js";
import {
  DEFAULT_RESOLUTION,
  DEFAULT_VIDEO_RATIO,
  PROJECT_ART_STYLE_OPTIONS,
  PROJECT_GENRE_OPTIONS,
  RESOLUTION_OPTIONS,
  VIDEO_RATIO_OPTIONS,
} from "./projectOptions.js";

/** 宣传内容类型的稳定值域；校验入口与服务端策略共用此定义。 */
export const PromoPurposeSchema = z.enum(["ua_creative", "social_short", "official_trailer"]);
/** 项目和循环任务可声明的宣传内容类型。 */
export type PromoPurpose = z.infer<typeof PromoPurposeSchema>;
/** 旧数据缺少宣传目的时按 UA 创意片处理，以保持现有生成前置条件。 */
export const DEFAULT_PROMO_PURPOSE: PromoPurpose = "ua_creative";

/** 每种宣传目的要求的内容证明与审核处理方式。 */
export type PromoPurposePolicy = {
  /** 是否必须提供真实玩法画面作为证明。 */
  gameplayProofRequired: boolean;
  /** 无法确定合规性时转人工审核或直接失败。 */
  uncertainGate: "manual" | "fail";
  /** 是否需要披露合成或推广内容。 */
  disclosureRequired: boolean;
};

/** 各宣传目的的固定策略表；`official_trailer` 合规不确定时直接失败，不做人工兜底。 */
const PROMO_PURPOSE_POLICIES: Record<PromoPurpose, PromoPurposePolicy> = {
  ua_creative: {
    gameplayProofRequired: true,
    uncertainGate: "manual",
    disclosureRequired: false,
  },
  social_short: {
    gameplayProofRequired: false,
    uncertainGate: "manual",
    disclosureRequired: true,
  },
  official_trailer: {
    gameplayProofRequired: true,
    uncertainGate: "fail",
    disclosureRequired: true,
  },
};

/** 返回该宣传目的固定的审核策略；硬性禁止项不受此策略放宽。 */
export function getPromoPurposePolicy(purpose: PromoPurpose): PromoPurposePolicy {
  return PROMO_PURPOSE_POLICIES[purpose];
}

/**
 * 按循环任务优先、项目配置兜底的顺序解析宣传目的；都缺失时使用默认值。
 * 取值不在 `PromoPurposeSchema` 内时抛 zod 错误，不做静默兜底。
 */
export function resolvePromoPurpose(input?: {
  projectPurpose?: unknown;
  loopPurpose?: unknown;
}): PromoPurpose {
  const selected = input?.loopPurpose ?? input?.projectPurpose;
  return selected == null ? DEFAULT_PROMO_PURPOSE : PromoPurposeSchema.parse(selected);
}

/** 用于硬性内容审核的风险标记；未设置视为未命中。 */
export type PromoPurposeContentFlags = {
  fakePlayerTestimonial?: boolean;
  impersonatedPerson?: boolean;
  syntheticFootageAsGameplay?: boolean;
};

/** 内容触犯的硬性禁止项，供调用方记录具体违规原因。 */
export type PromoPurposeViolation =
  | "fake_player_testimonial"
  | "impersonated_person"
  | "synthetic_footage_as_gameplay";

/** 检查各宣传目的都不得放宽的内容禁项，返回命中的稳定错误码。 */
export function validatePromoPurposeContent(
  purpose: PromoPurpose,
  content: PromoPurposeContentFlags,
): PromoPurposeViolation[] {
  // 这条断言只为拦住未类型化调用方传入的非法取值；三项禁项对所有目的都成立，结果不随 purpose 变化。
  PromoPurposeSchema.parse(purpose);
  const violations: PromoPurposeViolation[] = [];
  if (content.fakePlayerTestimonial) violations.push("fake_player_testimonial");
  if (content.impersonatedPerson) violations.push("impersonated_person");
  if (content.syntheticFootageAsGameplay) violations.push("synthetic_footage_as_gameplay");
  return violations;
}

/** 登录用户的最小共享记录形状；密码字段始终只保存派生哈希。 */
export const UserSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  /** scrypt 派生哈希；绝不保存原始密码。 */
  passwordHash: z.string(),
  locale: Locale.default("en"),
  /** 创建时间戳，单位毫秒。 */
  createdAt: z.number(),
});
/** 通过用户 schema 校验后的共享用户记录。 */
export type User = z.infer<typeof UserSchema>;

/** 项目持久化记录的解析契约，兼容未写入新默认字段的旧数据。 */
export const ProjectSchema = z.object({
  id: z.string(),
  userId: z.string(),
  name: z.string().min(1),
  intro: z.string().default(""),
  /** 项目类型标识；当前默认值用于漫画剧情流程，其他类型留待后续扩展。 */
  projectType: z.string().default("comic_drama"),
  promoPurpose: PromoPurposeSchema.default(DEFAULT_PROMO_PURPOSE),
  artStyle: z.string().default(""),
  /** null 表示项目未指定导演风格，使用流程默认配置。 */
  directorStyleId: z.string().nullable().default(null),
  genre: z.string().default(""),
  /** 项目旁白音色，指向本项目 `voice_profiles.id`；null 表示未指定。 */
  narratorVoiceProfileId: z.string().nullable().default(null),
  /** 预计剧集数量，必须为正整数。 */
  episodeCount: z.number().int().positive().default(60),
  /** 单集目标时长，单位秒；该值是项目规划口径，不是生成任务超时。 */
  episodeDurationSec: z.number().int().positive().default(90),
  /** 目标成片画幅，默认竖屏；读取端宽容，写入由 `ProjectCreateSchema` 收敛到 `VIDEO_RATIO_OPTIONS`。 */
  videoRatio: z.string().default(DEFAULT_VIDEO_RATIO),
  /** 项目默认出图清晰度档位；读取端宽容，写入由 `ProjectCreateSchema` 收敛到 `RESOLUTION_OPTIONS`。 */
  imageQuality: z.string().default(DEFAULT_RESOLUTION),
  /** 创建时间戳，单位毫秒。 */
  createdAt: z.number(),
  /** 最近更新时间戳，单位毫秒。 */
  updatedAt: z.number(),
});
/** 通过项目 schema 校验后的持久化项目记录。 */
export type Project = z.infer<typeof ProjectSchema>;

/** 创建项目时允许客户端提交的字段；选项字段在入口处收敛到共享值域。 */
export const ProjectCreateSchema = z.object({
  name: z.string().min(1),
  intro: z.string().default(""),
  projectType: z.string().default("comic_drama"),
  promoPurpose: PromoPurposeSchema.default(DEFAULT_PROMO_PURPOSE),
  artStyle: z.enum(PROJECT_ART_STYLE_OPTIONS).default(PROJECT_ART_STYLE_OPTIONS[0]),
  directorStyleId: z.string().nullable().default(null),
  genre: z.enum(PROJECT_GENRE_OPTIONS).default(PROJECT_GENRE_OPTIONS[0]),
  episodeCount: z.number().int().positive().default(60),
  episodeDurationSec: z.number().int().positive().default(90),
  videoRatio: z.enum(VIDEO_RATIO_OPTIONS).default(DEFAULT_VIDEO_RATIO),
  imageQuality: z.enum(RESOLUTION_OPTIONS).default(DEFAULT_RESOLUTION),
});
/** 通过 ProjectCreateSchema 校验并补齐默认值后的创建输入。 */
export type ProjectCreateInput = z.infer<typeof ProjectCreateSchema>;
