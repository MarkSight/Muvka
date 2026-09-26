/**
 * Creation home API client (首页会话式生成与项目选择 C-001/C-004/C-005,
 * T-E06-F02-032/T-E06-F03-033).
 *
 * Uses `requestJson` (shared typed API wrapper from `api.ts`), which preserves
 * the structured error body for 422, 409, and other status codes, and properly
 * categorises 401 as "unauthorized".
 * Components stay pure — only the shell calls this module.
 */

import type {
  CreationScopeSelection,
  GenerationCapabilityConflict,
  GenerationRecipe,
  projectGenerationCapabilityForUi,
} from "@markartland/shared";
import { requestJson } from "../api";
import type {
  CreationModelCatalogEntry,
  CreationModelCatalogResponse,
} from "../creationModelCatalog";

export type UiCapabilityProjection = ReturnType<typeof projectGenerationCapabilityForUi>;

export interface GenerationValidateOk {
  valid: true;
  normalizedRecipe: GenerationRecipe;
  capabilities: UiCapabilityProjection[];
  /** D-017 projection over every offered profile (spec bar bootstrap). */
  allCapabilities: UiCapabilityProjection[];
  automaticAdjustments: unknown[];
}

export interface GenerationValidateInvalid {
  valid: false;
  normalizedRecipe?: GenerationRecipe;
  conflicts: GenerationCapabilityConflict[];
  profileConflicts?: { profileRef: string; conflicts: GenerationCapabilityConflict[] }[];
  /** D-009: the real matrix renders even while the draft is illegal. */
  allCapabilities: UiCapabilityProjection[];
}

export type GenerationValidateResult = GenerationValidateOk | GenerationValidateInvalid;

/** C-004: side-effect-free recipe validation for the composer precheck. */
export async function validateGenerationDraft(input: {
  scope: CreationScopeSelection;
  threadId?: string;
  recipe: GenerationRecipe;
}): Promise<GenerationValidateResult> {
  const result = await requestJson<GenerationValidateResult>("/api/generations/validate", {
    method: "POST",
    json: input,
  });
  if (!result.ok) throw new Error(`validate_failed_${result.failure.status}`);
  return result.data;
}

/**
 * Model catalog for the composer (registry projections grouped into model
 * families, with per-user availability and recommended defaults). The shell
 * boots the draft from it so defaults always match a runnable model.
 */
export async function fetchCreationModelCatalog(): Promise<CreationModelCatalogEntry[]> {
  const result = await requestJson<CreationModelCatalogResponse>("/api/generations/catalog");
  if (!result.ok) throw new Error(`catalog_failed_${result.failure.status}`);
  return Array.isArray(result.data?.models) ? result.data.models : [];
}

/** AI 润色 request body (`POST /api/creation/prompt-polish`). */
export interface PromptPolishInput {
  text: string;
  familyId: string;
  modality: "image" | "video";
  mode: GenerationRecipe["mode"];
  references: { image: number; video: number; audio: number };
  durationSec?: number;
  aspect?: string;
  nativeAudio?: boolean;
}

export type PromptPolishResult =
  | { ok: true; text: string }
  | { ok: false; reason: "text_model_unavailable" | "failed" };

/**
 * 2026-09-25: `status === 0` from `requestJson` means the `fetch` itself
 * rejected — the request never reached the server (see `api.ts`'s network
 * catch block) — as opposed to a real HTTP response the server chose to send
 * (409/502/etc). In this app's local-first runtime (Next dev HMR recompiling
 * after any file save, or the pinned Electron window's backend restarting),
 * that's the single most common failure this call actually hits: caught live
 * via the network inspector as a literal `net::ERR_CONNECTION_REFUSED` on one
 * attempt, with the identical next attempt succeeding milliseconds later.
 * Retrying is safe specifically BECAUSE status 0 means nothing executed
 * server-side yet (nothing to duplicate) and polish itself is uncharged and
 * side-effect-free (see the module docstring above `polishSkillFor`).
 */
const POLISH_NETWORK_RETRY_DELAYS_MS = [300, 700];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function polishPromptText(input: PromptPolishInput): Promise<PromptPolishResult> {
  let result = await requestJson<{ text: string }, { error?: string }>(
    "/api/creation/prompt-polish",
    { method: "POST", json: input },
  );
  for (const retryDelayMs of POLISH_NETWORK_RETRY_DELAYS_MS) {
    if (result.ok || result.failure.status !== 0) break;
    await delay(retryDelayMs);
    result = await requestJson<{ text: string }, { error?: string }>(
      "/api/creation/prompt-polish",
      { method: "POST", json: input },
    );
  }
  if (result.ok && typeof result.data?.text === "string" && result.data.text.trim()) {
    return { ok: true, text: result.data.text };
  }
  if (!result.ok && result.failure.status === 409) {
    return { ok: false, reason: "text_model_unavailable" };
  }
  return { ok: false, reason: "failed" };
}

/** One row of 我的空间 · 记录 (`GET /api/creation/records`). */
export type GenerationRecordRow = CreationRequestSummaryRow & {
  threadId: string;
  threadTitle: string;
};

export interface GenerationRecordPage {
  items: GenerationRecordRow[];
  nextCursor: string | null;
}

export async function fetchCreationRecords(input: {
  status: "all" | "active" | "succeeded" | "failed";
  query?: string;
  cursor?: string | null;
}): Promise<GenerationRecordPage> {
  const params = new URLSearchParams({ status: input.status, limit: "30" });
  if (input.query?.trim()) params.set("q", input.query.trim());
  if (input.cursor) params.set("cursor", input.cursor);
  const result = await requestJson<GenerationRecordPage>(`/api/creation/records?${params}`);
  if (!result.ok) throw new Error(`records_failed_${result.failure.status}`);
  return result.data;
}

export interface GenerationSubmitOk {
  requestId: string;
  attemptId: string;
  taskId: string;
  threadId: string;
  reused: boolean;
  normalizedRecipe: GenerationRecipe;
}

export type GenerationSubmitFailure =
  | { kind: "capability_conflict"; conflicts: GenerationCapabilityConflict[] }
  | { kind: "invalid_recipe" }
  | { kind: "input_version"; mediaVersionId?: string }
  | { kind: "idempotency_conflict" }
  | { kind: "request_failed"; status: number };

export type GenerationSubmitOutcome =
  | { ok: true; data: GenerationSubmitOk }
  | { ok: false; failure: GenerationSubmitFailure };

/** C-005: creates the request/attempt/task; 422 carries field-level conflicts. */
export async function submitGeneration(input: {
  threadId: string;
  recipe: GenerationRecipe;
  requestId: string;
}): Promise<GenerationSubmitOutcome> {
  const result = await requestJson<GenerationSubmitOk, Record<string, unknown>>(
    "/api/generations",
    { method: "POST", json: input },
  );

  if (result.ok) {
    if (
      result.data &&
      typeof result.data.requestId === "string" &&
      typeof result.data.attemptId === "string"
    ) {
      return { ok: true, data: result.data };
    }
    return { ok: false, failure: { kind: "request_failed", status: 200 } };
  }

  const status = result.failure.status;
  const errorBody = (result.failure.body ?? {}) as {
    error?: string;
    conflicts?: GenerationCapabilityConflict[];
    mediaVersionId?: string;
  };

  switch (errorBody.error) {
    case "capability_conflict":
      return {
        ok: false,
        failure: { kind: "capability_conflict", conflicts: errorBody.conflicts ?? [] },
      };
    case "invalid_recipe":
      return { ok: false, failure: { kind: "invalid_recipe" } };
    case "input_version_missing":
    case "input_version_forbidden":
      return {
        ok: false,
        failure: { kind: "input_version", mediaVersionId: errorBody.mediaVersionId },
      };
    case "idempotency_conflict":
      return { ok: false, failure: { kind: "idempotency_conflict" } };
    default:
      return { ok: false, failure: { kind: "request_failed", status } };
  }
}

/** C-001: creates the uncommitted thread for the chosen draft scope. */
export async function createCreationThread(scope: CreationScopeSelection): Promise<{ id: string }> {
  const result = await requestJson<{ thread: { id: string } }>("/api/creation/threads", {
    method: "POST",
    json: { scope },
  });
  if (!result.ok) throw new Error(`create_thread_failed_${result.failure.status}`);
  return { id: result.data.thread.id };
}

/* --- Timeline + asset reads and C-008 archive (T-E06-F07-037/038) --------- */

/** Fields of the `GET /api/creation/assets` version summary DTO (C-007). */
export interface CreationAssetItem {
  id: string;
  mediaKind: string;
  mediaType: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  fps: number | null;
  hasAudioTrack: boolean;
  createdAt: number;
  sourceKind: string | null;
  /** Original upload file name; null for generated outputs. */
  displayName: string | null;
}

export interface CreationAssetPage {
  items: CreationAssetItem[];
  nextCursor: string | null;
}

/** C-007: one assets page (tab + required scope params validated upstream). */
export async function listCreationAssets(input: {
  tab: "session" | "private" | "project";
  threadId?: string | null;
  projectId?: string | null;
  cursor?: string | null;
  limit?: number;
}): Promise<CreationAssetPage> {
  const params = new URLSearchParams();
  params.set("tab", input.tab);
  if (input.threadId) params.set("threadId", input.threadId);
  if (input.projectId) params.set("projectId", input.projectId);
  if (input.cursor) params.set("cursor", input.cursor);
  params.set("limit", String(input.limit ?? 40));
  const result = await requestJson<CreationAssetPage>(`/api/creation/assets?${params.toString()}`);
  if (!result.ok) throw new Error(`assets_failed_${result.failure.status}`);
  return result.data;
}

/** One output row nested in a `?requests=1` request summary (C-003). */
export interface CreationRequestOutputRow {
  id: string;
  requestId: string;
  ordinal: number;
  state: string;
  hasNativeAudio: boolean;
  lateResult: boolean;
  mediaVersionId: string | null;
  errorReason: string | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  mediaKind: string | null;
}

/** One `?requests=1` request summary row (C-003 thread detail digest). */
export interface CreationRequestSummaryRow {
  id: string;
  state: string;
  modality: string;
  promptText: string;
  createdAt: number;
  parentRequestId: string | null;
  operation: string | null;
  /** The recipe's frozen requested aspect; null for "adaptive" video or a legacy row. */
  aspect: string | null;
  outputs: CreationRequestOutputRow[];
}

export interface CreationTimelinePage {
  thread: unknown;
  requests: { items: CreationRequestSummaryRow[]; nextCursor: string | null };
}

/** C-003: cursor-stable request digests for the creation timeline. */
export async function fetchCreationTimelineRequests(
  threadId: string,
  cursor?: string | null,
  limit?: number,
): Promise<CreationTimelinePage> {
  const params = new URLSearchParams();
  params.set("requests", "1");
  params.set("limit", String(limit ?? 40));
  if (cursor) params.set("cursor", cursor);
  const result = await requestJson<CreationTimelinePage>(
    `/api/creation/threads/${encodeURIComponent(threadId)}?${params.toString()}`,
  );
  if (!result.ok) throw new Error(`timeline_failed_${result.failure.status}`);
  return result.data;
}

/** C-008 preview plan (no membership rows written). */
export interface MediaArchivePreview {
  mediaVersionId: string;
  targetProjectId: string;
  targetScopeId: string;
  newMembership: boolean;
  noByteCopy: boolean;
  lineageVersionIds: string[];
}

export interface MediaArchiveCommit {
  mediaVersionId: string;
  targetScopeId: string;
  membershipId: string;
  reused: boolean;
  lineageCommitted: number;
}

/**
 * C-008 step 1: read-only archive plan for one version → one project.
 * 404 (foreign/deleted target or invisible version) surfaces as a throw.
 */
export async function previewMediaArchive(
  versionId: string,
  targetProjectId: string,
): Promise<MediaArchivePreview> {
  const result = await requestJson<{ preview?: MediaArchivePreview }>(
    `/api/media-versions/${encodeURIComponent(versionId)}/copy-to-project`,
    { method: "POST", json: { targetProjectId } },
  );
  if (!result.ok) throw new Error(`archive_preview_failed_${result.failure.status}`);
  if (!result.data.preview) throw new Error("archive_preview_failed_200");
  return result.data.preview;
}

/** C-008 step 2: idempotent commit (replay answers reused=true). */
export async function commitMediaArchive(
  versionId: string,
  targetProjectId: string,
): Promise<MediaArchiveCommit> {
  const result = await requestJson<{ commit?: MediaArchiveCommit }>(
    `/api/media-versions/${encodeURIComponent(versionId)}/copy-to-project`,
    { method: "POST", json: { targetProjectId, confirm: true } },
  );
  if (!result.ok) throw new Error(`archive_commit_failed_${result.failure.status}`);
  if (!result.data.commit) throw new Error("archive_commit_failed_200");
  return result.data.commit;
}

/* --- D-011 scope-aware upload + authorized media download ----------------- */

/** One stored version of an upload response (`POST /api/creation/assets/upload`). */
export interface CreationUploadedVersion {
  id: string;
  name: string;
  size: number;
  type: string;
  mediaKind: string;
  reused: boolean;
}

/** One rejected file of an upload response — reported per file, never thrown. */
export interface CreationUploadFailure {
  error: string;
  name: string;
}

export type CreationUploadResult = CreationUploadedVersion | CreationUploadFailure;

export function isUploadedVersion(result: CreationUploadResult): result is CreationUploadedVersion {
  return typeof (result as CreationUploadedVersion).id === "string";
}

/**
 * D-011: scope-aware upload for the creation home. The server resolves the
 * user and the scope (`requireProject` for project scopes, private scope from
 * the session), so the client sends only the scope choice + the files — never a
 * userId. Multipart bodies go through `requestJson` with the Content-Type left
 * to the browser (boundary) and the structured failure body preserved.
 */
export async function uploadCreationAssets(input: {
  scope: CreationScopeSelection;
  files: FileList | readonly File[] | null;
}): Promise<CreationUploadResult[]> {
  const files = input.files ? Array.from(input.files) : [];
  if (files.length === 0) return [];
  const form = new FormData();
  form.set("scopeKind", input.scope.kind);
  if (input.scope.kind === "project") form.set("projectId", input.scope.projectId);
  for (const file of files) form.append("files", file);
  const result = await requestJson<{ versions?: CreationUploadResult[] }>(
    "/api/creation/assets/upload",
    { method: "POST", body: form },
  );
  if (!result.ok) throw new Error(`upload_failed_${result.failure.status}`);
  return result.data.versions ?? [];
}

/**
 * The authorized media entry (`GET /api/media-versions/[id]`, owner or active
 * membership checked) — one URL owner for preview AND download, so a candidate
 * can never be fetched from a raw storage path (D-011).
 */
export function mediaVersionUrl(versionId: string): string {
  return `/api/media-versions/${encodeURIComponent(versionId)}`;
}

/** Stable, extension-free download name for one candidate version. */
export function candidateDownloadFilename(input: {
  mediaKind: string | null;
  ordinal: number;
  mediaVersionId: string;
}): string {
  const kind = input.mediaKind?.trim() || "media";
  return `${kind}-${input.ordinal + 1}-${input.mediaVersionId}`;
}

/**
 * D-011 download: streams the authorized media entry through a programmatic
 * anchor so a candidate button downloads instead of navigating. Same-origin
 * `download` therefore stays on the authorized route — no new serving path.
 */
export function triggerMediaVersionDownload(versionId: string, filename?: string): void {
  const anchor = document.createElement("a");
  anchor.href = mediaVersionUrl(versionId);
  anchor.download = filename ?? versionId;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/**
 * Permanent single-candidate delete (2026-09-25): the corner delete button on
 * a generated result card. No soft state, no restore path in the UI.
 */
export async function deleteGenerationOutput(outputId: string): Promise<void> {
  const result = await requestJson<{ deleted: true }>(
    `/api/generations/outputs/${encodeURIComponent(outputId)}`,
    { method: "DELETE" },
  );
  if (!result.ok) throw new Error(`delete_failed_${result.failure.status}`);
}
