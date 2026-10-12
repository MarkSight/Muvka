/**
 * 项目音色库命令口：`voiceProfiles` 的唯一写 owner。
 *
 * 隔离：每个命令先取 `context.projectId`，缺失返回 `invalid_input`；所有读写都带 `projectId`
 * 条件，别的项目的 profile 一律按不存在处理。
 * 规则：来源 / 授权 / 状态 / 锚点的联动由 shared `voiceProfileRuleViolation` 校验，库层 CHECK 兜底；
 * 声音字节只经媒体版本持有，这里只校验锚点是本库的 audio 媒体版本，不碰文件路径。
 * 幂等：预设音色按 (项目, 预设 id) 复用既有行，「准备角色音色」可以安全重放。
 * 被 `ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现调用形态的表写入。
 */

import { type MarkArtLandDb, mediaAssetVersions, voiceProfiles } from "@markartland/db";
import {
  type VoiceProfileConsent,
  VoiceProfileConsentSchema,
  type VoiceProfileQa,
  VoiceProfileQaSchema,
  type VoiceProfileSourceKind,
  newId,
  now,
  voiceProfileRuleViolation,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/** 新建 profile 的入参；`consent` 缺省为 `synthetic`（预设与设计音色）。 */
export type VoiceProfileInput = {
  name: string;
  sourceKind: VoiceProfileSourceKind;
  language?: string;
  gender?: string;
  ageHint?: string;
  styleHint?: string;
  designInstructions?: string | null;
  sourceTtsModel?: string | null;
  sourceVoiceId?: string | null;
  consent?: VoiceProfileConsent;
};

function inProject(db: MarkArtLandDb, projectId: string, id: string) {
  return db
    .select()
    .from(voiceProfiles)
    .where(and(eq(voiceProfiles.projectId, projectId), eq(voiceProfiles.id, id)))
    .get();
}

/**
 * 新建一条草稿 profile（无锚点）。
 *
 * 入参不满足来源联动规则 → `invalid_input`。`preset` 来源在项目内按预设 id 复用，命中返回既有行
 * 且 `reused: true`。
 */
export function createVoiceProfile(
  db: MarkArtLandDb,
  context: OperationContext,
  input: VoiceProfileInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const consent = VoiceProfileConsentSchema.safeParse(input.consent ?? { kind: "synthetic" });
  if (!consent.success) return domainFailure("invalid_input", "consent declaration is invalid");
  const name = input.name.trim();
  if (!name) return domainFailure("invalid_input", "name is required");
  const violation = voiceProfileRuleViolation({
    sourceKind: input.sourceKind,
    state: "draft",
    anchorMediaVersionId: null,
    designInstructions: input.designInstructions ?? null,
    sourceVoiceId: input.sourceVoiceId ?? null,
    consent: consent.data,
  });
  if (violation) return domainFailure("invalid_input", violation);
  if (input.sourceKind === "preset") {
    const existing = db
      .select()
      .from(voiceProfiles)
      .where(
        and(
          eq(voiceProfiles.projectId, projectId),
          eq(voiceProfiles.sourceKind, "preset"),
          eq(voiceProfiles.sourceVoiceId, input.sourceVoiceId ?? ""),
        ),
      )
      .get();
    if (existing) return domainSuccess(existing, [], { reused: true });
  }
  const timestamp = now();
  const row = {
    id: newId("vp"),
    projectId,
    name,
    sourceKind: input.sourceKind,
    state: "draft",
    anchorMediaVersionId: null,
    anchorTranscript: "",
    language: input.language ?? "",
    gender: input.gender ?? "",
    ageHint: input.ageHint ?? "",
    styleHint: input.styleHint ?? "",
    designInstructions: input.designInstructions ?? null,
    sourceTtsModel: input.sourceTtsModel ?? null,
    sourceVoiceId: input.sourceVoiceId ?? null,
    consent: consent.data,
    qa: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  db.insert(voiceProfiles).values(row).run();
  return domainSuccess(row, []);
}

/** 读一条 profile；不属于当前项目 → `not_found`。 */
export function getVoiceProfile(db: MarkArtLandDb, context: OperationContext, id: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = inProject(db, projectId, id);
  return row ? domainSuccess(row, []) : domainFailure("not_found", "Voice profile not found");
}

/** 列出项目内的 profile，按创建时间升序；缺 projectId 返回空数组。 */
export function listVoiceProfiles(db: MarkArtLandDb, context: OperationContext) {
  const projectId = projectIdFrom(context);
  if (!projectId) return [];
  return db
    .select()
    .from(voiceProfiles)
    .where(eq(voiceProfiles.projectId, projectId))
    .orderBy(voiceProfiles.createdAt, voiceProfiles.id)
    .all();
}

/** 定锚点所需的输入；`qa` 缺省为未校验。 */
export type VoiceProfileAnchorInput = {
  anchorMediaVersionId: string;
  anchorTranscript: string;
  language: string;
  qa?: VoiceProfileQa;
};

/**
 * 定锚点：profile 变为 `ready`。
 *
 * 锚点必须是库里已登记的 audio 媒体版本（否则 `invalid_relation`），逐字转写不得为空；
 * `retired` 的 profile 不能再定锚（`invalid_transition`）。可对 `ready` 重复调用以换锚点。
 */
export function markVoiceProfileReady(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  input: VoiceProfileAnchorInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = inProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Voice profile not found");
  if (row.state === "retired")
    return domainFailure("invalid_transition", "A retired voice profile cannot be anchored");
  if (!input.anchorTranscript.trim())
    return domainFailure("invalid_input", "anchorTranscript is required");
  const qa = input.qa === undefined ? null : VoiceProfileQaSchema.safeParse(input.qa);
  if (qa && !qa.success) return domainFailure("invalid_input", "qa result is invalid");
  const version = db
    .select({ mediaKind: mediaAssetVersions.mediaKind })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.anchorMediaVersionId))
    .get();
  if (!version || version.mediaKind !== "audio")
    return domainFailure("invalid_relation", "Anchor must be an existing audio media version");
  db.update(voiceProfiles)
    .set({
      state: "ready",
      anchorMediaVersionId: input.anchorMediaVersionId,
      anchorTranscript: input.anchorTranscript,
      language: input.language,
      qa: qa?.success ? qa.data : null,
      updatedAt: now(),
    })
    .where(and(eq(voiceProfiles.projectId, projectId), eq(voiceProfiles.id, id)))
    .run();
  const value = inProject(db, projectId, id);
  return value
    ? domainSuccess(value, [])
    : domainFailure("operation_failed", "Voice profile disappeared after update");
}

/** 停用 profile（保留行与锚点供交付审计）；已停用时 `reused: true`。 */
export function retireVoiceProfile(db: MarkArtLandDb, context: OperationContext, id: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = inProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Voice profile not found");
  if (row.state === "retired") return domainSuccess(row, [], { reused: true });
  db.update(voiceProfiles)
    .set({ state: "retired", updatedAt: now() })
    .where(and(eq(voiceProfiles.projectId, projectId), eq(voiceProfiles.id, id)))
    .run();
  return domainSuccess({ ...row, state: "retired" }, []);
}
