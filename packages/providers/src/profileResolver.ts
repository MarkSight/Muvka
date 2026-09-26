/**
 * 生成请求的 profile 解析：拿一份 recipe 对照当前 profile 表与账号可用性，选出这次要用哪个 profile。
 *
 * 顺序：能力校验 → 可用性（连接缺失或 `unavailable` 出局，`degraded` 保留）→ pinned 过滤 → 排序取第一。
 * 排序优先级见 `compareResolvedProfiles`；pinned 只做过滤不做提权，pin 到一个不可用的 profile 一样会落空。
 * 回退：没有任何候选通过时返回 `ok: false`。此时 `conflicts` 只登记能力冲突，因可用性或 pinned 落空的失败
 *   它是空数组——调用方要说出原因必须读 `trace`，只看 `conflicts` 会把「账号没连」报成「能力冲突」。
 */

import {
  type GenerationCapabilityConflict,
  type GenerationCapabilityProfile,
  GenerationCapabilityProfileSchema,
  type GenerationRecipe,
  normalizeGenerationRecipe,
  validateGenerationRecipeCapability,
} from "@markartland/shared";
import { z } from "zod";

/**
 * 账号可用性输入，一个 provider 一条；`strict()` 拒绝多余字段。
 * `state` 为 `unavailable` 的 provider 直接出局，`degraded` 仍参与排序；三个 score 只在排序时两两比较
 * （`qualityScore` 越大越优先，`costScore` 反之），本层不做归一化。
 */
export const GenerationProviderAvailabilitySchema = z
  .object({
    providerId: z.string().trim().min(1),
    state: z.enum(["connected", "degraded", "unavailable"]),
    qualityScore: z.number().finite().default(0),
    costScore: z.number().finite().nonnegative().default(0),
    speedScore: z.number().finite().default(0),
  })
  .strict();
/** 解析使用的可用性形状（schema 输出）：三个 score 已按 0 补齐。 */
export type GenerationProviderAvailability = z.infer<typeof GenerationProviderAvailabilitySchema>;
/** 调用方传入的可用性形状（schema 输入）：省略的 score 按 0 补齐。 */
export type GenerationProviderAvailabilityInput = z.input<
  typeof GenerationProviderAvailabilitySchema
>;

/**
 * 单条解析轨迹，回答「为什么没选它」。
 *
 * 一次解析会为每个候选累积多条：能力与可用性各一条，pinned 时每个候选再记一条，最后给选中者记一条 ranking。
 * `reasons` 是错误 code 或偏好标记，原样透传给调用方做诊断，不在这一层翻译。
 */
export type GenerationProfileResolutionTrace = {
  profileRef: string;
  stage: "capability" | "availability" | "pin" | "ranking";
  outcome: "accepted" | "rejected" | "selected";
  reasons: readonly string[];
};

/** 选中的 profile 与解析当时的账号可用性快照；可用性不落库，只用于本次决策与诊断。 */
export type ResolvedGenerationProfile = {
  profile: GenerationCapabilityProfile;
  availability: GenerationProviderAvailability;
};

/**
 * 解析结果，两种情况都带回归一化后的 recipe。
 *
 * 成功时 `chosen` 是排序第一名，`alternatives` 是其余候选（已按同一规则排好，可直接用于降级或重试）。
 * 失败时只给 `conflicts` 与 `trace`；`conflicts` 可能为空数组，含义见文件头。
 */
export type GenerationProfileResolution =
  | {
      ok: true;
      normalizedRecipe: GenerationRecipe;
      chosen: ResolvedGenerationProfile;
      alternatives: ResolvedGenerationProfile[];
      trace: GenerationProfileResolutionTrace[];
    }
  | {
      ok: false;
      normalizedRecipe: GenerationRecipe;
      conflicts: Array<{
        profileRef: string;
        conflicts: GenerationCapabilityConflict[];
      }>;
      trace: GenerationProfileResolutionTrace[];
    };

/** 轨迹与日志里识别一个 profile 用的稳定标识：`providerId:modelName:profileVersion`。 */
function profileRef(profile: GenerationCapabilityProfile): string {
  return `${profile.providerId}:${profile.modelName}:${profile.profileVersion}`;
}

/**
 * 候选排序比较器，负数表示 `left` 更优先。逐项比较，前一项相等才看后一项：
 *
 * 1. 视频模态下 MiniMax H3 系（`providerId` 含 `minimax` 且 `modelName` 以 `minimax-h3` 开头）优先；
 * 2. H3 系内部基础模型 `minimax-h3` 优先；
 * 3. 已连接（`connected`）优先于 `degraded`；
 * 4. `qualityScore` 高者优先，其次 `costScore` 低者，再次 `speedScore` 高者；
 * 5. 最后按 `profileRef` 字符串序兜底，保证同一候选集合下排序结果稳定。
 *
 * 第 1、2 条是产品取舍而非能力差异：H3 的 `-Max` 只能由用户显式指定，不会被自动选来做替换。
 */
function compareResolvedProfiles(
  modality: GenerationRecipe["modality"],
  left: ResolvedGenerationProfile,
  right: ResolvedGenerationProfile,
): number {
  const minimaxPreference = (entry: ResolvedGenerationProfile) =>
    modality === "video" &&
    entry.profile.providerId.toLowerCase().includes("minimax") &&
    entry.profile.modelName.toLowerCase().startsWith("minimax-h3")
      ? 1
      : 0;
  // H3 系里基础模型是默认选择；`-Max` 属于用户显式升级，不做自动替换。
  const h3BasePreference = (entry: ResolvedGenerationProfile) =>
    entry.profile.modelName.toLowerCase() === "minimax-h3" ? 1 : 0;
  const health = (entry: ResolvedGenerationProfile) =>
    entry.availability.state === "connected" ? 1 : 0;
  return (
    minimaxPreference(right) - minimaxPreference(left) ||
    h3BasePreference(right) - h3BasePreference(left) ||
    health(right) - health(left) ||
    right.availability.qualityScore - left.availability.qualityScore ||
    left.availability.costScore - right.availability.costScore ||
    right.availability.speedScore - left.availability.speedScore ||
    profileRef(left.profile).localeCompare(profileRef(right.profile))
  );
}

/**
 * 从候选 profile 中解析出本次生成要用的一个。纯函数、不查库、不探测网络：同样的输入总是同样的输出。
 *
 * 账号健康、成本与限流事实由调用方通过 `availability` 传入；`inputFacts` 是各素材版本的实际时长（秒），
 * 供 `validateGenerationRecipeCapability` 校验「参考视频与 edit_target 的总时长」这类依赖素材属性的规则。
 *
 * 失败（`ok: false`）只在没有任何候选走完全部过滤时发生。`conflicts` 只覆盖能力校验的冲突，
 * 因可用性缺失或 pinned 未命中而失败时它是空数组，要区分这两种情况必须读 `trace`。
 * `alternatives` 是排序后除 `chosen` 之外的候选，可直接用于重试或人工降级。
 */
export function resolveGenerationProfile(input: {
  recipe: GenerationRecipe;
  profiles: readonly GenerationCapabilityProfile[];
  availability: readonly GenerationProviderAvailabilityInput[];
  inputFacts?: ReadonlyArray<{ mediaVersionId: string; durationSec?: number }>;
}): GenerationProfileResolution {
  const normalizedRecipe = normalizeGenerationRecipe(input.recipe);
  const profiles = input.profiles.map((profile) =>
    GenerationCapabilityProfileSchema.parse(profile),
  );
  const availabilityByProvider = new Map(
    input.availability.map((entry) => {
      const parsed = GenerationProviderAvailabilitySchema.parse(entry);
      return [parsed.providerId, parsed] as const;
    }),
  );
  const trace: GenerationProfileResolutionTrace[] = [];
  const conflicts: Array<{ profileRef: string; conflicts: GenerationCapabilityConflict[] }> = [];
  const capable: GenerationCapabilityProfile[] = [];

  for (const profile of profiles) {
    const ref = profileRef(profile);
    const profileConflicts = validateGenerationRecipeCapability({
      recipe: normalizedRecipe,
      profile,
      inputFacts: input.inputFacts,
    });
    if (profileConflicts.length > 0) {
      conflicts.push({ profileRef: ref, conflicts: profileConflicts });
      trace.push({
        profileRef: ref,
        stage: "capability",
        outcome: "rejected",
        reasons: profileConflicts.map((entry) => entry.code),
      });
      continue;
    }
    capable.push(profile);
    trace.push({ profileRef: ref, stage: "capability", outcome: "accepted", reasons: [] });
  }

  const available: ResolvedGenerationProfile[] = [];
  for (const profile of capable) {
    const ref = profileRef(profile);
    const account = availabilityByProvider.get(profile.providerId);
    if (!account || account.state === "unavailable") {
      trace.push({
        profileRef: ref,
        stage: "availability",
        outcome: "rejected",
        reasons: [account ? "provider_unavailable" : "provider_connection_missing"],
      });
      continue;
    }
    available.push({ profile, availability: account });
    trace.push({
      profileRef: ref,
      stage: "availability",
      outcome: "accepted",
      reasons: account.state === "degraded" ? ["provider_degraded"] : [],
    });
  }

  let eligible = available;
  const selection = normalizedRecipe.selection;
  if (selection.policy === "pinned" && "providerId" in selection) {
    const { providerId, modelName } = selection;
    eligible = available.filter(
      (entry) => entry.profile.providerId === providerId && entry.profile.modelName === modelName,
    );
    for (const entry of available) {
      const selected = eligible.includes(entry);
      trace.push({
        profileRef: profileRef(entry.profile),
        stage: "pin",
        outcome: selected ? "accepted" : "rejected",
        reasons: selected ? [] : ["not_user_pinned_profile"],
      });
    }
  }

  if (eligible.length === 0) {
    return { ok: false, normalizedRecipe, conflicts, trace };
  }

  const ranked = [...eligible].sort((left, right) =>
    compareResolvedProfiles(normalizedRecipe.modality, left, right),
  );
  const [chosen, ...alternatives] = ranked;
  if (!chosen) {
    return { ok: false, normalizedRecipe, conflicts, trace };
  }
  trace.push({
    profileRef: profileRef(chosen.profile),
    stage: "ranking",
    outcome: "selected",
    reasons:
      normalizedRecipe.modality === "video" &&
      chosen.profile.providerId.toLowerCase().includes("minimax") &&
      chosen.profile.modelName.toLowerCase().startsWith("minimax-h3")
        ? ["minimax_h3_video_preference"]
        : ["quality_cost_speed_order"],
  });
  return { ok: true, normalizedRecipe, chosen, alternatives, trace };
}
