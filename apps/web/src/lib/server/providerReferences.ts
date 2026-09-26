/**
 * 本地文件与技能包上传成 provider 侧引用（provider reference），并缓存上传结果。
 *
 * 数据通道：Agent 附件 / 技能包 → 本模块 → `ai` SDK 的 `uploadFile`/`uploadSkill` → provider 侧；
 * 结果落在 `provider_file_references` / `provider_skill_references` 两表，供后续请求直接引用。
 * 引用是受保护字段：`providerReference` 只是 provider 侧的可寻址 id，真正能读它的是上传时那份凭证，
 * 所以缓存行的 `configId` 是归属键，同一个引用不跨 owner 复用，历史行的 `configId` 为 NULL 时视为归属
 * 未知（docs/designs/2026-08-20-用户绑定LLM连接隔离.md）；没有对应凭证的调用方拿不到文件内容。
 * 不变量：
 *   1. 同一份内容（sha256 + 字节数 + MIME + provider/model + purpose + 来源 + configId）只上传一次；
 *      上传中的行不重复传，超过接管阈值才允许下一个调用者接管。
 *   2. `ready` 且未过期才复用；`failed`/`interrupted` 的下次调用会重新上传。
 * 降级：上传能力缺失、上传失败或正在上传时，文件退回 inline 把字节直接带进请求，技能退回本地执行，
 * 生成本身不会因为引用不可用而失败。
 * 边界：本模块不判断调用方有没有权用这份凭证；`providerDef` 与 `providerConfig` 必须来自同一 owner，
 * 由调用方（`llm.ts`、Agent 流的附件解析）保证。
 * 测试：`apps/web/src/lib/server/providerReferences.test.ts`。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentProviderOptions } from "@markartland/agent";
import {
  type MarkArtLandDb,
  materializeForProvider,
  providerFileReferences,
  providerSkillReferences,
} from "@markartland/db";
import {
  providerReferenceCapabilities,
  resolveProviderReferenceUploadApis,
} from "@markartland/providers";
import { newId } from "@markartland/shared";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import { type ProviderReference, uploadFile, uploadSkill } from "ai";
import { and, eq } from "drizzle-orm";
import { auditOwner } from "./audit/auditOwner";
import { resolveTrustedLocalFile } from "./localRefPolicy";

type UploadFileFn = typeof uploadFile;
type UploadSkillFn = typeof uploadSkill;

/** 进行中的文件上传，按去重键合并同一进程内的并发调用；跨进程不去重，靠数据库行的上传状态兜底。 */
const fileUploadInflight = new Map<string, Promise<ProviderFileReferenceResult>>();
/** 进行中的技能上传，语义同 `fileUploadInflight`。 */
const skillUploadInflight = new Map<string, Promise<ProviderSkillReferenceResult>>();
/** 上传中状态超过 10 分钟视为上一个进程没跑完，允许新的调用者接管这一行。 */
const DEFAULT_UPLOAD_TAKEOVER_MS = 10 * 60 * 1000;

/**
 * 文件引用的解析结果：`provider_reference` 表示已上传并拿到 provider 侧引用；`inline` 表示退回把
 * 字节带进请求（`reason` 是稳定原因串）；`unsupported` 表示连 inline 都不该做（本地引用无效），
 * `errorCode` 是稳定错误码。
 */
export type ProviderFileReferenceResult =
  | {
      mode: "provider_reference";
      providerReference: ProviderReference;
      mediaType: string;
      filename?: string;
      /** `hit` = 复用缓存行；`uploaded` = 本次上传成功。 */
      cache: "hit" | "uploaded";
    }
  | { mode: "inline"; mediaType: string; data: Uint8Array; filename?: string; reason: string }
  | { mode: "unsupported"; reason: string; errorCode: string };

/** 技能引用的解析结果；技能无法 inline，上传不可用时只能 `unsupported`，由调用方退回本地执行。 */
export type ProviderSkillReferenceResult =
  | {
      mode: "provider_reference";
      providerReference: ProviderReference;
      cache: "hit" | "uploaded";
    }
  | { mode: "unsupported"; reason: string; errorCode: string };

/** 解析文件引用要的全部上下文；`providerDef`/`providerConfig` 必须同属一个 owner。 */
export interface ResolveProviderFileReferenceInput {
  db: MarkArtLandDb;
  providerDef: ProviderDef;
  providerConfig: ProviderConfig;
  modelName: string;
  /** 本地文件引用，交给 `resolveTrustedLocalFile` 校验；不接受的形态返回 `unsupported`。 */
  localRef: string;
  mediaType: string;
  filename?: string;
  /** provider 侧用途，默认 `inference`；参与去重键。 */
  purpose?: string;
  /** 来源类别与来源行 id，参与去重键并进审计事件；默认 `unknown` / 空串。 */
  sourceKind?: string;
  sourceId?: string;
  /** 注入时钟（epoch ms），测试用；缺省 `Date.now`。 */
  now?: () => number;
  /** 上传中接管阈值，单位 ms；缺省 `DEFAULT_UPLOAD_TAKEOVER_MS`。 */
  uploadTakeoverMs?: number;
  /** 注入上传实现，测试用；缺省 `ai` 包的 `uploadFile`。 */
  upload?: UploadFileFn;
}

/** 待上传的技能包：内容由 `md5` 标识，文件从 `rootDir` 下的相对路径读。 */
export interface ProviderSkillSourceForUpload {
  name: string;
  /** 技能包内容摘要；内容变了一定重新上传。 */
  md5: string;
  rootDir: string;
  /** 相对 `rootDir` 的附加文件（`SKILL.md` 由 `skillUploadFiles` 固定加上）。 */
  files: string[];
}

/** 解析技能引用要的全部上下文；归属要求同 `ResolveProviderFileReferenceInput`。 */
export interface ResolveProviderSkillReferenceInput {
  db: MarkArtLandDb;
  providerDef: ProviderDef;
  providerConfig: ProviderConfig;
  modelName: string;
  skill: ProviderSkillSourceForUpload;
  /** 注入时钟（epoch ms），测试用；缺省 `Date.now`。 */
  now?: () => number;
  /** 上传中接管阈值，单位 ms；缺省 `DEFAULT_UPLOAD_TAKEOVER_MS`。 */
  uploadTakeoverMs?: number;
  /** 注入上传实现，测试用；缺省 `ai` 包的 `uploadSkill`。 */
  upload?: UploadSkillFn;
}

/**
 * 把本地文件解析成 provider 侧引用，必要时上传一次。
 *
 * 前置：`localRef` 必须是 data root 内的本地文件（`resolveTrustedLocalFile` 校验越界、非文件与
 * 100 MB 上限），不满足就转成 `unsupported`。能力判定来自 `providerReferenceCapabilities`：
 * 声明不支持文件上传的 provider/model 直接退回 inline。
 * 幂等：同一去重键命中 `ready` 且未过期的行返回 `cache: "hit"`，不重复上传。
 * 副作用：上传成功或失败都会写 `provider_file_references` 并记一条 `provider_reference` 审计事件；
 * 上传失败退回 inline，生成继续。
 * 返回的 `unsupported` 只用于「本地引用本身不可用」，不做降级重试。
 */
export async function resolveProviderFileReference(
  input: ResolveProviderFileReferenceInput,
): Promise<ProviderFileReferenceResult> {
  let materialized: string;
  try {
    materialized = resolveTrustedLocalFile(input.localRef);
  } catch (err) {
    // 本地引用策略拒绝：区分「文件不存在」和「引用形态非法」两个稳定错误码。
    const missing =
      err instanceof Error &&
      ("code" in err ? String((err as NodeJS.ErrnoException).code) === "ENOENT" : false);
    auditProviderReference("file", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      mediaType: input.mediaType,
      filename: input.filename,
      sourceKind: input.sourceKind ?? "unknown",
      sourceId: input.sourceId ?? "",
      errorCode: missing
        ? "provider_reference_local_file_missing"
        : "provider_reference_local_ref_invalid",
      errorReason: errorMessage(err),
    });
    return {
      mode: "unsupported",
      errorCode: missing
        ? "provider_reference_local_file_missing"
        : "provider_reference_local_ref_invalid",
      reason: errorMessage(err),
    };
  }
  // 走不到的兜底：`resolveTrustedLocalFile` 只返回 data root 内的真实路径，不会给出 URL。
  if (/^(https?:|data:|blob:)/i.test(materialized)) {
    auditProviderReference("file", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      mediaType: input.mediaType,
      filename: input.filename,
      sourceKind: input.sourceKind ?? "unknown",
      sourceId: input.sourceId ?? "",
      errorCode: "provider_reference_remote_ref",
    });
    return {
      mode: "unsupported",
      errorCode: "provider_reference_remote_ref",
      reason: "Remote or data URLs are not uploaded into provider reference cache.",
    };
  }
  // resolver 刚 stat 过，这里只兜住两次调用之间文件被删的竞态。
  if (!existsSync(materialized)) {
    auditProviderReference("file", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      mediaType: input.mediaType,
      filename: input.filename,
      sourceKind: input.sourceKind ?? "unknown",
      sourceId: input.sourceId ?? "",
      errorCode: "provider_reference_local_file_missing",
    });
    return {
      mode: "unsupported",
      errorCode: "provider_reference_local_file_missing",
      reason: `Local file is missing: ${input.localRef}`,
    };
  }

  const capabilities = providerReferenceCapabilities(input.providerDef, input.modelName);
  const bytes = readFileSync(materialized);
  const stat = statSync(materialized);
  const filename = input.filename ?? basename(materialized);
  const purpose = input.purpose ?? "inference";
  const sourceKind = input.sourceKind ?? "unknown";
  const sourceId = input.sourceId ?? "";
  const sha256 = sha256Hex(bytes);

  // provider/model 没声明文件上传能力就整份读进内存跟着请求走；审计里只记摘要前缀，不记内容。
  if (!capabilities.fileUpload) {
    auditProviderReference("file", "inline", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      mediaType: input.mediaType,
      filename,
      byteLength: stat.size,
      sourceKind,
      sourceId,
      sha256Prefix: sha256.slice(0, 12),
      reason: "provider_file_upload_unsupported",
    });
    return {
      mode: "inline",
      mediaType: input.mediaType,
      data: bytes,
      filename,
      reason: "provider_file_upload_unsupported",
    };
  }

  // 去重键与 `provider_file_references` 的唯一索引列一致：内容 + 归属 + 用途 + 来源。
  // 用 \0 拼接，避免各段里出现分隔符时两条不同的键撞成一个。
  const inflightKey = [
    "file",
    sha256,
    stat.size,
    input.mediaType,
    input.providerDef.id,
    input.modelName,
    purpose,
    sourceKind,
    sourceId,
    input.providerConfig.id,
  ].join("\0");
  return withInflight(fileUploadInflight, inflightKey, () =>
    resolveProviderFileReferenceUpload({
      input,
      bytes,
      filename,
      materializedSize: stat.size,
      purpose,
      sourceKind,
      sourceId,
      sha256,
    }),
  );
}

/**
 * 文件引用的实际上传路径（已跳过本地策略与能力判定）。
 *
 * 先按去重键查缓存行：`ready` 且未过期直接命中；`uploading` 且未过接管阈值说明别处正在传，退回 inline
 * 不重复上传；否则插入新行或接管旧行、置为 `uploading`，调 provider API 上传成功写 `ready`，
 * 失败写 `failed` 并退回 inline。全流程以 `configId` 作为归属列，不留全局引用。
 */
async function resolveProviderFileReferenceUpload(input: {
  input: ResolveProviderFileReferenceInput;
  bytes: Uint8Array;
  filename: string;
  materializedSize: number;
  purpose: string;
  sourceKind: string;
  sourceId: string;
  sha256: string;
}): Promise<ProviderFileReferenceResult> {
  const existing = input.input.db
    .select()
    .from(providerFileReferences)
    .where(
      and(
        eq(providerFileReferences.sha256, input.sha256),
        eq(providerFileReferences.byteLength, input.materializedSize),
        eq(providerFileReferences.mediaType, input.input.mediaType),
        eq(providerFileReferences.providerId, input.input.providerDef.id),
        eq(providerFileReferences.modelName, input.input.modelName),
        eq(providerFileReferences.purpose, input.purpose),
        eq(providerFileReferences.sourceKind, input.sourceKind),
        eq(providerFileReferences.sourceId, input.sourceId),
        // 一份凭证创建的引用在别人的凭证或系统层下无效——绝不跨归属复用
        // （docs/designs/2026-08-20-用户绑定LLM连接隔离.md）。
        eq(providerFileReferences.configId, input.input.providerConfig.id),
      ),
    )
    .get();

  const now = input.input.now?.() ?? Date.now();
  if (
    existing?.state === "ready" &&
    existing.providerReference &&
    !isExpired(existing.expiresAt, now)
  ) {
    auditProviderReference("file", "hit", {
      providerId: input.input.providerDef.id,
      modelName: input.input.modelName,
      mediaType: input.input.mediaType,
      filename: existing.filename ?? input.filename,
      byteLength: input.materializedSize,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sha256Prefix: input.sha256.slice(0, 12),
      referenceState: existing.state,
    });
    return {
      mode: "provider_reference",
      providerReference: existing.providerReference,
      mediaType: input.input.mediaType,
      filename: existing.filename ?? input.filename,
      cache: "hit",
    };
  }
  // 另一个调用者正在传同一份文件：这次先用 inline 走通请求，不重复上传。
  if (
    existing?.state === "uploading" &&
    !isUploadStale(existing.updatedAt, now, input.input.uploadTakeoverMs)
  ) {
    auditProviderReference("file", "inline", {
      providerId: input.input.providerDef.id,
      modelName: input.input.modelName,
      mediaType: input.input.mediaType,
      filename: existing.filename ?? input.filename,
      byteLength: input.materializedSize,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sha256Prefix: input.sha256.slice(0, 12),
      referenceState: existing.state,
      errorCode: "provider_file_upload_in_progress",
    });
    return {
      mode: "inline",
      mediaType: input.input.mediaType,
      data: input.bytes,
      filename: existing.filename ?? input.filename,
      reason: "provider_file_upload_in_progress_fallback",
    };
  }

  const rowId = existing?.id ?? newId("pfr");
  if (!existing) {
    input.input.db
      .insert(providerFileReferences)
      .values({
        id: rowId,
        localRef: input.input.localRef,
        sha256: input.sha256,
        byteLength: input.materializedSize,
        mediaType: input.input.mediaType,
        filename: input.filename,
        providerId: input.input.providerDef.id,
        modelName: input.input.modelName,
        purpose: input.purpose,
        sourceKind: input.sourceKind,
        sourceId: input.sourceId,
        configId: input.input.providerConfig.id,
        state: "uploading",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    // 接管：先把上一次未完成的上传记成 interrupted 留痕，再自己置 uploading。
    if (existing.state === "uploading") {
      markProviderFileReferenceInterrupted(input.input.db, rowId);
    }
    input.input.db
      .update(providerFileReferences)
      .set({ state: "uploading", errorCode: null, errorReason: null, updatedAt: now })
      .where(eq(providerFileReferences.id, rowId))
      .run();
  }

  const apis = resolveProviderReferenceUploadApis(
    input.input.providerDef,
    input.input.providerConfig,
    input.input.modelName,
  );
  // 能力声明支持上传，但凭证里缺少对应的上传 API（如自定义 provider 没配）——记失败并退回 inline。
  if (!apis.files) {
    markProviderFileReferenceFailed(input.input.db, rowId, "provider_file_upload_api_missing");
    auditProviderReference("file", "inline", {
      providerId: input.input.providerDef.id,
      modelName: input.input.modelName,
      mediaType: input.input.mediaType,
      filename: input.filename,
      byteLength: input.materializedSize,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sha256Prefix: input.sha256.slice(0, 12),
      errorCode: "provider_file_upload_api_missing",
    });
    return {
      mode: "inline",
      mediaType: input.input.mediaType,
      data: input.bytes,
      filename: input.filename,
      reason: "provider_file_upload_api_missing",
    };
  }

  try {
    const startedAt = Date.now();
    const uploaded = await (input.input.upload ?? uploadFile)({
      api: apis.files as Parameters<UploadFileFn>[0]["api"],
      data: input.bytes,
      mediaType: input.input.mediaType,
      filename: input.filename,
    });
    input.input.db
      .update(providerFileReferences)
      .set({
        providerReference: uploaded.providerReference,
        state: "ready",
        errorCode: null,
        errorReason: null,
        updatedAt: Date.now(),
        lastVerifiedAt: Date.now(),
      })
      .where(eq(providerFileReferences.id, rowId))
      .run();
    auditProviderReference("file", "uploaded", {
      providerId: input.input.providerDef.id,
      modelName: input.input.modelName,
      mediaType: input.input.mediaType,
      filename: input.filename,
      byteLength: input.materializedSize,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sha256Prefix: input.sha256.slice(0, 12),
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return {
      mode: "provider_reference",
      providerReference: uploaded.providerReference,
      mediaType: input.input.mediaType,
      filename: input.filename,
      cache: "uploaded",
    };
  } catch (err) {
    // 上传失败不影响本次生成：行留 failed 供排查，这次直接把字节带进请求。
    markProviderFileReferenceFailed(
      input.input.db,
      rowId,
      "provider_file_upload_failed",
      errorMessage(err),
    );
    auditProviderReference("file", "inline", {
      providerId: input.input.providerDef.id,
      modelName: input.input.modelName,
      mediaType: input.input.mediaType,
      filename: input.filename,
      byteLength: input.materializedSize,
      sourceKind: input.sourceKind,
      sourceId: input.sourceId,
      sha256Prefix: input.sha256.slice(0, 12),
      errorCode: "provider_file_upload_failed",
      errorReason: errorMessage(err),
    });
    return {
      mode: "inline",
      mediaType: input.input.mediaType,
      data: input.bytes,
      filename: input.filename,
      reason: "provider_file_upload_failed_fallback",
    };
  }
}

/**
 * 把技能包解析成 provider 侧引用，必要时上传一次。
 *
 * provider/model 没声明技能上传能力时返回 `unsupported`（`errorCode` 为
 * `provider_skill_upload_unsupported`），调用方继续本地执行技能。
 * 其余语义与文件引用一致：同 md5 + provider/model + configId 命中 `ready` 未过期即复用，
 * 上传失败返回 `unsupported` 而不是 inline（技能包没有 inline 通道）。
 */
export async function resolveProviderSkillReference(
  input: ResolveProviderSkillReferenceInput,
): Promise<ProviderSkillReferenceResult> {
  const capabilities = providerReferenceCapabilities(input.providerDef, input.modelName);
  if (!capabilities.skillUpload) {
    auditProviderReference("skill", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      skillName: input.skill.name,
      skillMd5: input.skill.md5,
      errorCode: "provider_skill_upload_unsupported",
    });
    return {
      mode: "unsupported",
      errorCode: "provider_skill_upload_unsupported",
      reason: "Provider/model does not support provider skill uploads.",
    };
  }

  // 技能侧去重键：技能名 + 内容 md5 + provider/model + 归属凭证。
  const inflightKey = [
    "skill",
    input.skill.name,
    input.skill.md5,
    input.providerDef.id,
    input.modelName,
    input.providerConfig.id,
  ].join("\0");
  return withInflight(skillUploadInflight, inflightKey, () =>
    resolveProviderSkillReferenceUpload(input),
  );
}

/**
 * 技能引用的实际上传路径：查重、命中或接管缓存行、调用 provider 上传 API，最后写 `ready`/`failed`。
 *
 * 与文件路径的差别只有一个：另一个进程正在上传时返回 `unsupported` 让调用方本地执行技能，
 * 不能用 inline 兜底。
 */
async function resolveProviderSkillReferenceUpload(
  input: ResolveProviderSkillReferenceInput,
): Promise<ProviderSkillReferenceResult> {
  const existing = input.db
    .select()
    .from(providerSkillReferences)
    .where(
      and(
        eq(providerSkillReferences.skillName, input.skill.name),
        eq(providerSkillReferences.skillMd5, input.skill.md5),
        eq(providerSkillReferences.providerId, input.providerDef.id),
        eq(providerSkillReferences.modelName, input.modelName),
        // 归属口径与上面的文件引用一致：只命中本凭证上传的引用。
        eq(providerSkillReferences.configId, input.providerConfig.id),
      ),
    )
    .get();

  const now = input.now?.() ?? Date.now();
  if (
    existing?.state === "ready" &&
    existing.providerReference &&
    !isExpired(existing.expiresAt, now)
  ) {
    auditProviderReference("skill", "hit", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      skillName: input.skill.name,
      skillMd5: input.skill.md5,
      referenceState: existing.state,
    });
    return {
      mode: "provider_reference",
      providerReference: existing.providerReference,
      cache: "hit",
    };
  }
  if (
    existing?.state === "uploading" &&
    !isUploadStale(existing.updatedAt, now, input.uploadTakeoverMs)
  ) {
    auditProviderReference("skill", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      skillName: input.skill.name,
      skillMd5: input.skill.md5,
      referenceState: existing.state,
      errorCode: "provider_skill_upload_in_progress",
    });
    return {
      mode: "unsupported",
      errorCode: "provider_skill_upload_in_progress",
      reason: "Provider skill upload is already in progress; keep using local skill execution.",
    };
  }

  const rowId = existing?.id ?? newId("psr");
  if (!existing) {
    input.db
      .insert(providerSkillReferences)
      .values({
        id: rowId,
        skillName: input.skill.name,
        skillMd5: input.skill.md5,
        providerId: input.providerDef.id,
        modelName: input.modelName,
        configId: input.providerConfig.id,
        state: "uploading",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    // 接管同上：旧的上传先记 interrupted，再自己置 uploading。
    if (existing.state === "uploading") {
      markProviderSkillReferenceInterrupted(input.db, rowId);
    }
    input.db
      .update(providerSkillReferences)
      .set({ state: "uploading", errorCode: null, errorReason: null, updatedAt: now })
      .where(eq(providerSkillReferences.id, rowId))
      .run();
  }

  const apis = resolveProviderReferenceUploadApis(
    input.providerDef,
    input.providerConfig,
    input.modelName,
  );
  if (!apis.skills) {
    markProviderSkillReferenceFailed(input.db, rowId, "provider_skill_upload_api_missing");
    auditProviderReference("skill", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      skillName: input.skill.name,
      skillMd5: input.skill.md5,
      errorCode: "provider_skill_upload_api_missing",
    });
    return {
      mode: "unsupported",
      errorCode: "provider_skill_upload_api_missing",
      reason: "Provider upload API is unavailable.",
    };
  }

  try {
    const startedAt = Date.now();
    const files = skillUploadFiles(input.skill);
    const uploaded = await (input.upload ?? uploadSkill)({
      api: apis.skills as Parameters<UploadSkillFn>[0]["api"],
      files,
      displayTitle: input.skill.name,
    });
    input.db
      .update(providerSkillReferences)
      .set({
        providerReference: uploaded.providerReference,
        state: "ready",
        errorCode: null,
        errorReason: null,
        updatedAt: Date.now(),
        lastVerifiedAt: Date.now(),
      })
      .where(eq(providerSkillReferences.id, rowId))
      .run();
    auditProviderReference("skill", "uploaded", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      skillName: input.skill.name,
      skillMd5: input.skill.md5,
      fileCount: files.length,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return {
      mode: "provider_reference",
      providerReference: uploaded.providerReference,
      cache: "uploaded",
    };
  } catch (err) {
    markProviderSkillReferenceFailed(
      input.db,
      rowId,
      "provider_skill_upload_failed",
      errorMessage(err),
    );
    auditProviderReference("skill", "unsupported", {
      providerId: input.providerDef.id,
      modelName: input.modelName,
      skillName: input.skill.name,
      skillMd5: input.skill.md5,
      errorCode: "provider_skill_upload_failed",
      errorReason: errorMessage(err),
    });
    return {
      mode: "unsupported",
      errorCode: "provider_skill_upload_failed",
      reason: "Provider skill upload failed; keep using local skill execution.",
    };
  }
}

/**
 * 读技能包的字节内容，转成上传 API 要的形状：固定带一份 `<技能名>/SKILL.md`，再按 `skill.files`
 * 追加其余文件，路径前缀技能名以免 provider 侧重名。
 *
 * 读文件失败会抛出（例如技能目录被删），由 `resolveProviderSkillReferenceUpload` 捕获成上传失败。
 */
export function skillUploadFiles(
  skill: ProviderSkillSourceForUpload,
): Parameters<UploadSkillFn>[0]["files"] {
  const files = [
    {
      path: `${skill.name}/SKILL.md`,
      data: readFileSync(join(skill.rootDir, "SKILL.md")),
    },
  ];
  for (const relativePath of skill.files) {
    files.push({
      path: `${skill.name}/${relativePath}`,
      data: readFileSync(join(skill.rootDir, relativePath)),
    });
  }
  return files;
}

/**
 * 把上传成功的技能引用转成 agent 的 provider options（Anthropic 的 `container.skills`）。
 *
 * 只挑 `provider_reference` 结果；一条都没有时返回 `undefined`，调用方按「没有技能上传」处理，
 * 不要合成空容器。
 */
export function anthropicSkillProviderOptions(
  skills: ProviderSkillReferenceResult[],
): AgentProviderOptions | undefined {
  const uploaded = skills
    .filter(
      (skill): skill is Extract<ProviderSkillReferenceResult, { mode: "provider_reference" }> =>
        skill.mode === "provider_reference",
    )
    .map((skill) => ({
      type: "custom" as const,
      providerReference: skill.providerReference,
    }));
  if (uploaded.length === 0) return undefined;
  return {
    anthropic: {
      container: {
        skills: uploaded,
      },
    },
  };
}

/** 把文件引用行置为 `failed` 并记下错误码/原因；下次解析会重新上传。 */
function markProviderFileReferenceFailed(
  db: MarkArtLandDb,
  id: string,
  errorCode: string,
  errorReason?: string,
): void {
  db.update(providerFileReferences)
    .set({ state: "failed", errorCode, errorReason: errorReason ?? null, updatedAt: Date.now() })
    .where(eq(providerFileReferences.id, id))
    .run();
}

/** 接管前把上一次没跑完的上传记为 `interrupted`，保留它为什么没有结果。 */
function markProviderFileReferenceInterrupted(db: MarkArtLandDb, id: string): void {
  db.update(providerFileReferences)
    .set({
      state: "interrupted",
      errorCode: "provider_file_upload_interrupted",
      errorReason: "Previous provider file upload did not finish before takeover timeout.",
      updatedAt: Date.now(),
    })
    .where(eq(providerFileReferences.id, id))
    .run();
}

/** 把技能引用行置为 `failed`；语义同 `markProviderFileReferenceFailed`。 */
function markProviderSkillReferenceFailed(
  db: MarkArtLandDb,
  id: string,
  errorCode: string,
  errorReason?: string,
): void {
  db.update(providerSkillReferences)
    .set({ state: "failed", errorCode, errorReason: errorReason ?? null, updatedAt: Date.now() })
    .where(eq(providerSkillReferences.id, id))
    .run();
}

/** 接管前把上一次没跑完的技能上传记为 `interrupted`。 */
function markProviderSkillReferenceInterrupted(db: MarkArtLandDb, id: string): void {
  db.update(providerSkillReferences)
    .set({
      state: "interrupted",
      errorCode: "provider_skill_upload_interrupted",
      errorReason: "Previous provider skill upload did not finish before takeover timeout.",
      updatedAt: Date.now(),
    })
    .where(eq(providerSkillReferences.id, id))
    .run();
}

/** 文件内容的 sha256 十六进制串；同时用作去重键的一段和审计事件的摘要前缀。 */
function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 取错误消息；非 Error 抛出物（字符串等）直接转字符串，保证审计事件里总有一个可读原因。 */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 记一条 `provider_reference` 审计事件：`decision` 是这次解析的结论，
 * `payload` 是 provider/model/媒体类型与原因码等上下文。
 */
function auditProviderReference(
  kind: "file" | "skill",
  decision: "hit" | "uploaded" | "inline" | "unsupported",
  payload: Record<string, unknown>,
): void {
  auditOwner.event("provider_reference", {
    kind,
    decision,
    ...payload,
  });
}

/** provider 侧的过期时刻（epoch ms）是否已到；null 表示不自动过期。 */
function isExpired(expiresAt: number | null, now: number): boolean {
  return typeof expiresAt === "number" && expiresAt <= now;
}

/** 行上的 `updated_at` 距今是否已超过接管阈值（单位 ms，缺省 10 分钟）。 */
function isUploadStale(updatedAt: number, now: number, takeoverMs?: number): boolean {
  return now - updatedAt >= (takeoverMs ?? DEFAULT_UPLOAD_TAKEOVER_MS);
}

/**
 * 同一个 key 只跑一次 `start`：已有进行中的 promise 就直接返回它，让并发调用共享结果。
 *
 * promise 结束时从 bucket 删除，失败也不例外（`finally`），这样下一次调用可以重试；注意删除发生在
 * 调用者拿到结果之前，所以这里只做「同进程合并」，不构成跨进程锁。
 */
async function withInflight<T>(
  bucket: Map<string, Promise<T>>,
  key: string,
  start: () => Promise<T>,
): Promise<T> {
  const existing = bucket.get(key);
  if (existing) return existing;
  const promise = start().finally(() => bucket.delete(key));
  bucket.set(key, promise);
  return promise;
}
