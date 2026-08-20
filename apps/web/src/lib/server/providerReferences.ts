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

const fileUploadInflight = new Map<string, Promise<ProviderFileReferenceResult>>();
const skillUploadInflight = new Map<string, Promise<ProviderSkillReferenceResult>>();
const DEFAULT_UPLOAD_TAKEOVER_MS = 10 * 60 * 1000;

export type ProviderFileReferenceResult =
  | {
      mode: "provider_reference";
      providerReference: ProviderReference;
      mediaType: string;
      filename?: string;
      cache: "hit" | "uploaded";
    }
  | { mode: "inline"; mediaType: string; data: Uint8Array; filename?: string; reason: string }
  | { mode: "unsupported"; reason: string; errorCode: string };

export type ProviderSkillReferenceResult =
  | {
      mode: "provider_reference";
      providerReference: ProviderReference;
      cache: "hit" | "uploaded";
    }
  | { mode: "unsupported"; reason: string; errorCode: string };

export interface ResolveProviderFileReferenceInput {
  db: MarkArtLandDb;
  providerDef: ProviderDef;
  providerConfig: ProviderConfig;
  modelName: string;
  localRef: string;
  mediaType: string;
  filename?: string;
  purpose?: string;
  sourceKind?: string;
  sourceId?: string;
  now?: () => number;
  uploadTakeoverMs?: number;
  upload?: UploadFileFn;
}

export interface ProviderSkillSourceForUpload {
  name: string;
  md5: string;
  rootDir: string;
  files: string[];
}

export interface ResolveProviderSkillReferenceInput {
  db: MarkArtLandDb;
  providerDef: ProviderDef;
  providerConfig: ProviderConfig;
  modelName: string;
  skill: ProviderSkillSourceForUpload;
  now?: () => number;
  uploadTakeoverMs?: number;
  upload?: UploadSkillFn;
}

export async function resolveProviderFileReference(
  input: ResolveProviderFileReferenceInput,
): Promise<ProviderFileReferenceResult> {
  let materialized: string;
  try {
    materialized = resolveTrustedLocalFile(input.localRef);
  } catch (err) {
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
        // A reference created under one owner's key is not valid under
        // another's or the system's — never reuse across owners (D10/D13).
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
        // Same owner-scoping rationale as the file-reference match above.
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

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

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

function isExpired(expiresAt: number | null, now: number): boolean {
  return typeof expiresAt === "number" && expiresAt <= now;
}

function isUploadStale(updatedAt: number, now: number, takeoverMs?: number): boolean {
  return now - updatedAt >= (takeoverMs ?? DEFAULT_UPLOAD_TAKEOVER_MS);
}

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
