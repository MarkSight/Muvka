/**
 * Creation home API client (首页会话式生成与项目选择 C-001/C-004/C-005,
 * T-E06-F02-032/T-E06-F03-033).
 *
 * Raw `fetch` wrappers owned by `CreationHomeShell`. These deliberately do not
 * go through the shared `api()` helper for the generation calls: the composer
 * needs the 422 `capability_conflict` body (field-level conflicts) and the 409
 * idempotency marker verbatim, which `api()` would collapse into a string.
 * Components stay pure — only the shell calls this module.
 */

import type {
  CreationScopeSelection,
  GenerationCapabilityConflict,
  GenerationRecipe,
  projectGenerationCapabilityForUi,
} from "@markartland/shared";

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
  const res = await fetch("/api/generations/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error(`validate_failed_${res.status}`);
  return (await res.json()) as GenerationValidateResult;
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
  const res = await fetch("/api/generations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body: unknown = await res.json().catch(() => null);
  if (res.ok) {
    const data = body as Partial<GenerationSubmitOk> | null;
    if (data && typeof data.requestId === "string" && typeof data.attemptId === "string") {
      return { ok: true, data: data as GenerationSubmitOk };
    }
    return { ok: false, failure: { kind: "request_failed", status: res.status } };
  }
  const errorBody = (body ?? {}) as {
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
      return { ok: false, failure: { kind: "request_failed", status: res.status } };
  }
}

/** C-001: creates the uncommitted thread for the chosen draft scope. */
export async function createCreationThread(scope: CreationScopeSelection): Promise<{ id: string }> {
  const res = await fetch("/api/creation/threads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ scope }),
  });
  if (!res.ok) throw new Error(`create_thread_failed_${res.status}`);
  const body = (await res.json()) as { thread: { id: string } };
  return { id: body.thread.id };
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
  const res = await fetch(`/api/creation/assets?${params.toString()}`);
  if (!res.ok) throw new Error(`assets_failed_${res.status}`);
  return (await res.json()) as CreationAssetPage;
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
  const res = await fetch(
    `/api/creation/threads/${encodeURIComponent(threadId)}?${params.toString()}`,
  );
  if (!res.ok) throw new Error(`timeline_failed_${res.status}`);
  return (await res.json()) as CreationTimelinePage;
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
  const res = await fetch(`/api/media-versions/${encodeURIComponent(versionId)}/copy-to-project`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetProjectId }),
  });
  if (!res.ok) throw new Error(`archive_preview_failed_${res.status}`);
  const body = (await res.json()) as { preview?: MediaArchivePreview };
  if (!body.preview) throw new Error(`archive_preview_failed_${res.status}`);
  return body.preview;
}

/** C-008 step 2: idempotent commit (replay answers reused=true). */
export async function commitMediaArchive(
  versionId: string,
  targetProjectId: string,
): Promise<MediaArchiveCommit> {
  const res = await fetch(`/api/media-versions/${encodeURIComponent(versionId)}/copy-to-project`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ targetProjectId, confirm: true }),
  });
  if (!res.ok) throw new Error(`archive_commit_failed_${res.status}`);
  const body = (await res.json()) as { commit?: MediaArchiveCommit };
  if (!body.commit) throw new Error(`archive_commit_failed_${res.status}`);
  return body.commit;
}
