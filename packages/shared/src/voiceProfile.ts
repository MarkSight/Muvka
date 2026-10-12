/**
 * 项目音色库（`voice_profiles`）的共享契约：来源、状态、授权声明与锚点质检。
 *
 * 一条 profile 是项目内的一个可复用音色：`ready` 时由锚点音频（媒体版本）加逐字转写决定，
 * 之后按句合成一律以它为参考。库层 CHECK 与这里的 `superRefine` 表达同一组规则。
 */
import { z } from "zod";

/** 音色来源：内置预设、文本设计、用户上传样本。 */
export const VoiceProfileSourceKind = z.enum(["preset", "designed", "uploaded"]);
export type VoiceProfileSourceKind = z.infer<typeof VoiceProfileSourceKind>;

/** 状态：试听中 / 锚点已定 / 停用（不可再绑定，保留供交付审计）。 */
export const VoiceProfileState = z.enum(["draft", "ready", "retired"]);
export type VoiceProfileState = z.infer<typeof VoiceProfileState>;

/** 真人声音样本的授权声明字段；声明人与时间（epoch ms）必填。 */
const RealVoiceConsent = {
  declaredByUserId: z.string().min(1),
  declaredAt: z.number().int().nonnegative(),
  speakerName: z.string().optional(),
  note: z.string().optional(),
};

/** 授权声明：合成音色为 `synthetic`，上传样本必须是本人声音或已授权说话人。 */
export const VoiceProfileConsentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("synthetic") }),
  z.object({ kind: z.literal("own_voice"), ...RealVoiceConsent }),
  z.object({ kind: z.literal("authorized_speaker"), ...RealVoiceConsent }),
]);
export type VoiceProfileConsent = z.infer<typeof VoiceProfileConsentSchema>;

/** 锚点校验结果；时长 / 起始静音单位 ms，响度 LUFS，真峰值 dBTP，采样率 Hz。 */
export const VoiceProfileQaSchema = z.object({
  durationMs: z.number().nonnegative(),
  integratedLufs: z.number(),
  truePeakDb: z.number(),
  leadingSilenceMs: z.number().nonnegative(),
  sampleRateHz: z.number().int().positive(),
});
export type VoiceProfileQa = z.infer<typeof VoiceProfileQaSchema>;

/** 来源与授权声明、状态与锚点、来源专属字段之间的联动规则；合规返回 null，否则返回原因。 */
export function voiceProfileRuleViolation(profile: {
  sourceKind: VoiceProfileSourceKind;
  state: VoiceProfileState;
  anchorMediaVersionId: string | null;
  designInstructions: string | null;
  sourceVoiceId: string | null;
  consent: VoiceProfileConsent;
}): string | null {
  if (profile.state === "ready" && profile.anchorMediaVersionId === null)
    return "a ready voice profile needs an anchor media version";
  const synthetic = profile.consent.kind === "synthetic";
  if (profile.sourceKind === "uploaded" && synthetic)
    return "an uploaded voice needs a real-voice consent declaration";
  if (profile.sourceKind !== "uploaded" && !synthetic)
    return "only uploaded voices carry a real-voice consent declaration";
  if (profile.sourceKind === "designed" && !profile.designInstructions)
    return "a designed voice needs design instructions";
  if (profile.sourceKind === "preset" && !profile.sourceVoiceId)
    return "a preset voice needs its preset voice id";
  return null;
}

/** 一条音色 profile 的共享结构（与 `voice_profiles` 行对应）。 */
export const VoiceProfileSchema = z
  .object({
    id: z.string(),
    projectId: z.string(),
    name: z.string().min(1),
    sourceKind: VoiceProfileSourceKind,
    state: VoiceProfileState.default("draft"),
    /** 锚点音频的媒体版本 id；`ready` 必须非空。 */
    anchorMediaVersionId: z.string().nullable().default(null),
    /** 锚点逐字转写（克隆合成的 ref_text）。 */
    anchorTranscript: z.string().default(""),
    language: z.string().default(""),
    gender: z.string().default(""),
    ageHint: z.string().default(""),
    styleHint: z.string().default(""),
    designInstructions: z.string().nullable().default(null),
    sourceTtsModel: z.string().nullable().default(null),
    sourceVoiceId: z.string().nullable().default(null),
    consent: VoiceProfileConsentSchema,
    qa: VoiceProfileQaSchema.nullable().default(null),
    createdAt: z.number(),
    updatedAt: z.number(),
  })
  .superRefine((profile, ctx) => {
    const violation = voiceProfileRuleViolation(profile);
    if (violation) ctx.addIssue({ code: "custom", message: violation });
  });
export type VoiceProfile = z.infer<typeof VoiceProfileSchema>;
