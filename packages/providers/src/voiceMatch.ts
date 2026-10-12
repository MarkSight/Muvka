/**
 * 角色音色自动匹配：给一个人物画像，从当前 TTS 模型的音色列表里挑最合适的一个。
 *
 * 数据通道：`characterBios` 的人物画像 + TTS 模型定义里的 `voices` 列表 → 本模块 →
 * voice-binding 侧的任务 worker。只在角色没有显式绑定音色（`assets.voiceProfileId`）时兜底。
 *
 * 判据按「性别 → 年龄 → 风格关键词」三级打分，纯函数、无随机性；返回 `null` 表示没有可用音色
 * （音色列表为空，或全部被性别硬排除），不是出错。
 */

import type { TtsModelDefSchema } from "@markartland/shared";
import type { z } from "zod";

type Voice = z.infer<typeof TtsModelDefSchema>["voices"][number];

/**
 * 参与匹配的人物画像，全部来自 `characterBios`（`description` 取资产描述）。
 * 字段均为空串表示未知：未知字段不参与打分，也不会因此排除候选（性别为未知时不做性别过滤）。
 */
export interface VoiceMatchProfile {
  /** 人物名；当前不参与打分。 */
  name: string;
  /** 性别；用作硬筛——非空且与音色性别不符时直接排除该音色。 */
  gender: string;
  age: string;
  personality: string;
  /** 身份（职业、身世等），与 `personality`、`description` 一起做风格关键词匹配。 */
  identity: string;
  description: string;
}

/**
 * 从音色列表里挑一个最匹配的；列表为空或全被排除时返回 `null`。
 *
 * 打分：性别相符 +100、音色性别为 `neutral` +20（性别不符且非 neutral 直接跳过该音色）；
 * 年龄命中音色的 `ageHint` +30；`styleHint` 里每个长度 ≥ 4 且出现在画像文本里的词 +10。
 * 同分取音色列表中靠前的一个（严格大于才替换），所以结果稳定、与列表顺序绑定。
 * 文本比较统一转小写，命中判定是子串包含（`age.includes`），不做词边界切分。
 *
 * `null` 怎么处理由调用方决定：voice-binding worker 直接报错，storyboard 取对白音色的链路
 * 则回退到音色列表的第一个。画像字段全空时所有音色同分，取到的是列表第一个。
 */
export function matchVoice(profile: VoiceMatchProfile, voices: Voice[]): Voice | null {
  if (voices.length === 0) return null;
  let best: { voice: Voice; score: number } | null = null;

  const profileText =
    `${profile.personality} ${profile.identity} ${profile.description}`.toLowerCase();

  for (const voice of voices) {
    let score = 0;
    const gender = profile.gender.toLowerCase();
    const vGender = voice.gender.toLowerCase();
    if (gender && vGender) {
      if (vGender === gender || vGender === "neutral") score += gender === vGender ? 100 : 20;
      else continue; // 性别不符是硬排除——绝不能把异性音色绑到角色上
    }
    const age = profile.age.toLowerCase();
    if (age && voice.ageHint) {
      // 年龄是「软加权」不是硬筛：只要画像的年龄文本包含 ageHint 里的任一词就 +30，
      // 不命中也照常参与后面的风格匹配。取词数少的一方（ageHint）逐词试，避免长画像文本
      // 把匹配带偏。
      if (
        voice.ageHint
          .toLowerCase()
          .split(/\s+/)
          .some((w) => age.includes(w))
      )
        score += 30;
    }
    // 风格词是弱信号：每个命中 +10，只取长度 ≥ 4 的词——命中判定是子串包含，
    // 2~3 个字母的短词太容易误命中。权重上命中 10 个风格词即可盖过性别匹配的 100 分。
    for (const word of voice.styleHint.toLowerCase().split(/\s+/)) {
      if (word.length >= 4 && profileText.includes(word)) score += 10;
    }
    // 严格大于才替换：同分保留先出现的音色，因此结果与列表顺序绑定、可复现。
    if (!best || score > best.score) best = { voice, score };
  }
  return best?.voice ?? null;
}

/** {@link matchUniqueVoice} 的结果：明确区分「匹配到」与两类不能自动绑定的原因。 */
export type UniqueVoiceMatch =
  | { kind: "matched"; voice: Voice }
  /** 与角色性别相容的音色都已被本项目其他角色占用；调用方必须提示人工处理或引入新音色，不得复用。 */
  | { kind: "no_unique_voice" }
  /** 画像性别为空，不自动绑定（D-303：性别推断不出要求人工选）。 */
  | { kind: "gender_unknown" };

/**
 * 项目内音色唯一的匹配（D-303）：把 `occupiedVoiceIds` 从候选里移除后再走 {@link matchVoice} 的打分。
 * 与 `matchVoice` 的区别：性别为空不再兜底给第一个音色，而是返回 `gender_unknown`；
 * 候选耗尽返回 `no_unique_voice`，永远不静默复用已占用的音色。
 */
export function matchUniqueVoice(
  profile: VoiceMatchProfile,
  voices: Voice[],
  occupiedVoiceIds: Iterable<string>,
): UniqueVoiceMatch {
  if (!profile.gender.trim()) return { kind: "gender_unknown" };
  const occupied = new Set(occupiedVoiceIds);
  const voice = matchVoice(
    profile,
    voices.filter((candidate) => !occupied.has(candidate.voiceId)),
  );
  return voice ? { kind: "matched", voice } : { kind: "no_unique_voice" };
}

/** {@link assignProjectVoices} 的输入：`lockedVoiceId` 是用户在角色资产上确认过的音色（人工锁定）。 */
export interface ProjectVoiceRequest {
  key: string;
  profile: VoiceMatchProfile;
  lockedVoiceId?: string | null;
}

export type ProjectVoiceAssignment =
  | { kind: "matched"; voiceId: string }
  | { kind: "locked"; voiceId: string }
  /** 同一音色被多个角色锁定：先出现者保留，后者报冲突，由用户改选。 */
  | { kind: "locked_conflict"; voiceId: string }
  | { kind: "no_unique_voice" }
  | { kind: "gender_unknown" };

/**
 * 给整个项目的说话角色一次性分配音色（D-303）：先让所有人工锁定占位（锁定永远优先于自动匹配），
 * 再按输入顺序为其余角色匹配，已占用的音色不会再次分配。结果按 `key` 索引；
 * 同分结果与输入顺序、音色列表顺序绑定，可复现。
 */
export function assignProjectVoices(
  requests: ProjectVoiceRequest[],
  voices: Voice[],
): Record<string, ProjectVoiceAssignment> {
  const result: Record<string, ProjectVoiceAssignment> = {};
  const occupied = new Set<string>();
  for (const request of requests) {
    if (!request.lockedVoiceId) continue;
    if (occupied.has(request.lockedVoiceId)) {
      result[request.key] = { kind: "locked_conflict", voiceId: request.lockedVoiceId };
      continue;
    }
    occupied.add(request.lockedVoiceId);
    result[request.key] = { kind: "locked", voiceId: request.lockedVoiceId };
  }
  for (const request of requests) {
    if (request.lockedVoiceId) continue;
    const match = matchUniqueVoice(request.profile, voices, occupied);
    if (match.kind === "matched") {
      occupied.add(match.voice.voiceId);
      result[request.key] = { kind: "matched", voiceId: match.voice.voiceId };
    } else {
      result[request.key] = match;
    }
  }
  return result;
}
