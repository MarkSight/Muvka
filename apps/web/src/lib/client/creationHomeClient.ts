/**
 * 创作首页的接口客户端：草案校验、模型目录、AI 润色、创作记录、提交、时间线、资产、归档、上传与下载。
 *
 * 统一走 `api.ts` 的 `requestJson`——它保留 422/409 等状态码的结构化错误体，并把 401 归为「未授权」，
 * 所以本模块的错误分支按 `failure.status` 与响应体的 `error` 分流。
 * 边界：只负责取数与提交，组件保持纯展示，只有 Shell 调用本模块。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（C-001、C-003、C-004、C-005、C-007、C-008）
 */

import type {
  CreationScopeSelection,
  GenerationCapabilityConflict,
  GenerationRecipe,
  projectGenerationCapabilityForUi,
} from "@markartland/shared";
import { GenerationCapabilityConflictCodeSchema } from "@markartland/shared";
import { requestJson } from "../api";
import type {
  CreationModelCatalogEntry,
  CreationModelCatalogResponse,
} from "../creationModelCatalog";

const CREATION_ASSETS_ENDPOINT = "/api/creation/assets";

/** 能力矩阵的展示投影；由 `projectGenerationCapabilityForUi` 的返回类型推导。 */
export type UiCapabilityProjection = ReturnType<typeof projectGenerationCapabilityForUi>;

/** 草案校验通过时的结果。 */
export interface GenerationValidateOk {
  valid: true;
  /** 服务端补全、纠正后的配方；提交时要用这一份。 */
  normalizedRecipe: GenerationRecipe;
  /** 当前草案实际可用的能力投影。 */
  capabilities: UiCapabilityProjection[];
  /** 全部候选档案的能力投影，给规格条初始化用（D-017）；不受草案是否合法影响。 */
  allCapabilities: UiCapabilityProjection[];
  /** 服务端自动做的调整记录；界面只做提示。 */
  automaticAdjustments: unknown[];
}

/** 草案校验不通过时的结果。 */
export interface GenerationValidateInvalid {
  valid: false;
  /** 归一化后的配方；草案不合法时也可能缺省。 */
  normalizedRecipe?: GenerationRecipe;
  /** 字段级冲突，供 composer 就地标红。 */
  conflicts: GenerationCapabilityConflict[];
  /** 按档案分组的冲突；缺省表示服务端没有分组信息。 */
  profileConflicts?: { profileRef: string; conflicts: GenerationCapabilityConflict[] }[];
  /** 草案不合法时也要渲染真正的能力矩阵（D-009）。 */
  allCapabilities: UiCapabilityProjection[];
}

/** 草案校验结果：通过或不通过，不抛错给调用方。 */
export type GenerationValidateResult = GenerationValidateOk | GenerationValidateInvalid;

/** C-004：无副作用的配方校验，供 composer 提交前预检；失败抛 `validate_failed_<status>`。 */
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
 * 取 composer 用的模型目录：注册表投影按模型族分组，带每用户可用性与推荐默认值。
 *
 * Shell 用它初始化草案，保证默认值一定落在可运行的模型上。响应里 `models` 不是数组时给空数组。
 */
export async function fetchCreationModelCatalog(): Promise<CreationModelCatalogEntry[]> {
  const result = await requestJson<CreationModelCatalogResponse>("/api/generations/catalog");
  if (!result.ok) throw new Error(`catalog_failed_${result.failure.status}`);
  return Array.isArray(result.data?.models) ? result.data.models : [];
}

/** AI 润色请求体（`POST /api/creation/prompt-polish`）。 */
export interface PromptPolishInput {
  text: string;
  /** 模型族 ID，决定注入哪份技能文本。 */
  familyId: string;
  modality: "image" | "video";
  mode: GenerationRecipe["mode"];
  /** 已挂的参考素材数量，按模态分：图像、视频、音频。 */
  references: { image: number; video: number; audio: number };
  /** 视频时长，单位秒；图片路线不带。 */
  durationSec?: number;
  aspect?: string;
  /** 是否要原生音频（视频路线）。 */
  nativeAudio?: boolean;
}

/** 润色结果；失败时 `reason` 区分「没有可用的文本模型」与一般失败。 */
export type PromptPolishResult =
  | { ok: true; text: string }
  | { ok: false; reason: "text_model_unavailable" | "failed" };

/**
 * 润色请求的网络重试间隔，单位 ms。
 *
 * `requestJson` 的 `status === 0` 覆盖三种情况：`fetch` 被拒（请求根本没到服务端）、请求被取消、2xx 但
 * 响应体不是 JSON（见 `api.ts` 的说明）。第一种在本项目的本地优先运行方式下最常见：Next dev HMR 每次保存
 * 文件后重编译，或固定窗口的 Electron 后端重启。2026-09-25 在网络面板里抓到过一次字面量
 * `net::ERR_CONNECTION_REFUSED`，紧接着的下一次尝试几毫秒后就成功了。
 * 敢整段重试的依据不是「服务端一定没执行」——`status === 0` 并不保证这一点——而是润色本身不计费、无副作用
 * （见 `lib/server/creationPromptPolish.ts` 的不变量），重试最坏只多一次调用。调用方不传 AbortSignal，
 * 所以不存在「用户主动取消被当成失败重试」。
 */
const POLISH_NETWORK_RETRY_DELAYS_MS = [300, 700];

/** 等待若干毫秒，用于两次重试之间。 */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 请求 AI 润色并返回润色后的文本。
 *
 * 只对「请求没到服务端」这一类失败（`status === 0`）重试，最多两次，间隔见
 * `POLISH_NETWORK_RETRY_DELAYS_MS`；服务端明确返回 409 时给 `text_model_unavailable`，其余非 2xx 与
 * 空文本都算 `failed`。不抛错：润色只是输入增强，失败让调用方保留原文。
 */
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

/** 我的空间 · 记录里的一行：请求摘要加它所属的会话信息。 */
export type GenerationRecordRow = CreationRequestSummaryRow & {
  threadId: string;
  threadTitle: string;
};

/** 一页创作记录；`nextCursor` 为 null 表示到底了。 */
export interface GenerationRecordPage {
  items: GenerationRecordRow[];
  nextCursor: string | null;
}

/** 取一页创作记录（每页 30 条），支持状态过滤与关键词搜索；失败抛 `records_failed_<status>`。 */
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

/** 提交成功时服务端返回的 ID 集合与归一化配方。 */
export interface GenerationSubmitOk {
  requestId: string;
  attemptId: string;
  taskId: string;
  threadId: string;
  /** 命中幂等键而复用了已有请求（本次没有新建）时为 true。 */
  reused: boolean;
  normalizedRecipe: GenerationRecipe;
}

/** 提交失败的分类，调用方按 `kind` 决定提示与恢复动作。 */
export type GenerationSubmitFailure =
  /** 草案与所选档案能力冲突；`conflicts` 是字段级明细。 */
  | { kind: "capability_conflict"; conflicts: GenerationCapabilityConflict[] }
  /** 配方本身不合法（形状或取值）。 */
  | { kind: "invalid_recipe" }
  /** 引用的媒体版本不可用；`mediaVersionId` 指向出问题的那一个。 */
  | { kind: "input_version"; mediaVersionId?: string }
  /** 幂等键相同但内容不同。 */
  | { kind: "idempotency_conflict" }
  /** profile 钉住的 ComfyUI workflow 行已被删除；`modelName` 是钉住它的那个模型名。 */
  | { kind: "workflow_missing"; modelName?: string }
  /** 其他 HTTP 失败；`status` 是响应码。 */
  | { kind: "request_failed"; status: number };

/** 提交结果：成功带数据，失败带分类。 */
export type GenerationSubmitOutcome =
  | { ok: true; data: GenerationSubmitOk }
  | { ok: false; failure: GenerationSubmitFailure };

/** 提交接口的 conflicts 是完整resolver对象；旧平面数组也按字段契约读取。 */
function submissionCapabilityConflicts(
  value: unknown,
  recipe: GenerationRecipe,
): GenerationCapabilityConflict[] {
  const isFieldConflict = (item: unknown): item is GenerationCapabilityConflict => {
    if (!item || typeof item !== "object") return false;
    const field = item as Record<string, unknown>;
    return (
      GenerationCapabilityConflictCodeSchema.safeParse(field.code).success &&
      Array.isArray(field.path) &&
      field.path.every((part) => typeof part === "string" || typeof part === "number") &&
      typeof field.messageKey === "string"
    );
  };
  const isConflictList = (items: unknown): items is GenerationCapabilityConflict[] =>
    Array.isArray(items) && items.every(isFieldConflict);
  let fields: GenerationCapabilityConflict[];
  if (Array.isArray(value)) {
    if (!isConflictList(value)) return [];
    fields = value;
  } else {
    if (!value || typeof value !== "object") return [];
    const groups = (value as Record<string, unknown>).conflicts;
    if (!Array.isArray(groups)) return [];
    const isGroup = (
      group: unknown,
    ): group is { profileRef: string; conflicts: GenerationCapabilityConflict[] } => {
      if (!group || typeof group !== "object") return false;
      const entry = group as Record<string, unknown>;
      return typeof entry.profileRef === "string" && isConflictList(entry.conflicts);
    };
    if (!groups.every(isGroup)) return [];
    const selection = recipe.selection;
    const trace = (value as Record<string, unknown>).trace;
    // 自动选择已有能力匹配项却仍解析失败，原因在连接可用性；不能展示其他模型的字段冲突。
    if (
      selection.policy === "auto" &&
      Array.isArray(trace) &&
      trace.some((step) => step?.stage === "capability" && step?.outcome === "accepted")
    )
      return [];
    const relevant =
      selection.policy === "pinned"
        ? groups.filter((entry) =>
            entry.profileRef.startsWith(`${selection.providerId}:${selection.modelName}:`),
          )
        : groups.filter(
            (entry) =>
              !entry.conflicts.some(
                (field) =>
                  field.code === "modality_unsupported" || field.code === "mode_unsupported",
              ),
          );
    fields = relevant.flatMap((entry) => entry.conflicts);
  }
  const seen = new Set<string>();
  return fields.filter((field) => {
    const key = JSON.stringify([field.code, field.path]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * C-005：创建请求、尝试与任务；422 带回字段级冲突，其余非 2xx 按响应体的 `error` 分流成上面的失败类型。
 *
 * 2xx 但响应体缺 `requestId`/`attemptId` 时也算 `request_failed`（记 200），调用方不会拿到半个结果。
 * 不抛错：调用方按 `failure.kind` 决定提示文案。
 */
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
    conflicts?: unknown;
    mediaVersionId?: string;
    modelName?: string;
  };

  switch (errorBody.error) {
    case "capability_conflict": {
      const conflicts = submissionCapabilityConflicts(errorBody.conflicts, input.recipe);
      // 可用性或钉选失败可能没有字段冲突；仍要让Shell给出失败反馈并保留草稿。
      if (conflicts.length === 0) {
        return { ok: false, failure: { kind: "request_failed", status } };
      }
      return {
        ok: false,
        failure: { kind: "capability_conflict", conflicts },
      };
    }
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
    case "workflow_missing":
      return { ok: false, failure: { kind: "workflow_missing", modelName: errorBody.modelName } };
    default:
      return { ok: false, failure: { kind: "request_failed", status } };
  }
}

/** C-001：按选定的草稿作用域创建一条未提交的会话；失败抛 `create_thread_failed_<status>`。 */
export async function createCreationThread(
  scope: CreationScopeSelection,
  requestId?: string,
): Promise<{ id: string }> {
  const result = await requestJson<{ thread: { id: string } }>("/api/creation/threads", {
    method: "POST",
    json: { scope, ...(requestId ? { requestId } : {}) },
  });
  if (!result.ok) throw new Error(`create_thread_failed_${result.failure.status}`);
  return { id: result.data.thread.id };
}

// ── 时间线、资产读取与 C-008 归档 ─────────────────────────────────────────────

/** `GET /api/creation/assets` 返回的版本摘要（C-007）。 */
export interface CreationAssetItem {
  id: string;
  /** 媒体大类，如 image/video/audio。 */
  mediaKind: string;
  /** 更细的类型（MIME 或业务类型）。 */
  mediaType: string;
  /** 文件大小，单位：字节。 */
  byteLength: number;
  /** 宽度，单位 px；null 表示非图像或未知。 */
  width: number | null;
  /** 高度，单位 px；null 同上。 */
  height: number | null;
  /** 时长，单位 ms；null 表示非视音频或未知。 */
  durationMs: number | null;
  /** 帧率；null 表示未知。 */
  fps: number | null;
  hasAudioTrack: boolean;
  /** 创建时间，epoch 毫秒。 */
  createdAt: number;
  /** 来源类型；null 表示未记录（旧版本数据）。 */
  sourceKind: string | null;
  /** 上传时的原始文件名；生成产物为 null（界面用 `mediaType` 兜底显示）。 */
  displayName: string | null;
}

/** 一页资产；`nextCursor` 为 null 表示到底了。 */
export interface CreationAssetPage {
  items: CreationAssetItem[];
  nextCursor: string | null;
}

/** C-007：取一页资产；tab 与作用域参数由调用方保证合法，默认每页 40 条；失败抛 `assets_failed_<status>`。 */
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
  const result = await requestJson<CreationAssetPage>(
    `${CREATION_ASSETS_ENDPOINT}?${params.toString()}`,
  );
  if (!result.ok) throw new Error(`assets_failed_${result.failure.status}`);
  return result.data;
}

/** 只移出私人库，不删除媒体版本或底层文件；失败抛带 HTTP 状态的错误。 */
export async function removePrivateCreationAsset(
  mediaVersionId: string,
): Promise<{ removed: boolean }> {
  const result = await requestJson<{ removed: boolean }>(CREATION_ASSETS_ENDPOINT, {
    method: "DELETE",
    json: { mediaVersionId },
  });
  if (!result.ok) throw new Error(`private_asset_remove_failed_${result.failure.status}`);
  return result.data;
}

/** `?requests=1` 请求摘要里嵌套的一行输出（C-003）。 */
export interface CreationRequestOutputRow {
  id: string;
  requestId: string;
  /** 同一请求内的第几个输出，从 0 起，界面显示时加一。 */
  ordinal: number;
  state: string;
  hasNativeAudio: boolean;
  /** 该输出是生成结束后才补到的（late result）。 */
  lateResult: boolean;
  /** 产出对应的媒体版本；null 表示还没有产出。 */
  mediaVersionId: string | null;
  /** 失败原因文本；null 表示没有失败。 */
  errorReason: string | null;
  /** 宽度，单位 px；null 表示未知。 */
  width: number | null;
  /** 高度，单位 px；null 表示未知。 */
  height: number | null;
  /** 时长，单位 ms；null 表示非视音频或未知。 */
  durationMs: number | null;
  mediaKind: string | null;
}

/** `?requests=1` 返回的一行请求摘要（C-003，会话详情用的摘要素材）。 */
export interface CreationRequestSummaryRow {
  id: string;
  state: string;
  modality: string;
  promptText: string;
  /** 创建时间，epoch 毫秒。 */
  createdAt: number;
  /** 派生自哪个请求；null 表示原始请求。 */
  parentRequestId: string | null;
  /** 派生操作（variant/extend/regenerate）；null 表示不是派生。 */
  operation: string | null;
  /** 配方里冻结的请求画幅；null 表示视频自适应或旧数据行。 */
  aspect: string | null;
  outputs: CreationRequestOutputRow[];
}

/** 一页时间线请求：`thread` 前端当前不消费，用的是 `requests` 里的摘要。 */
export interface CreationTimelinePage {
  thread: unknown;
  requests: { items: CreationRequestSummaryRow[]; nextCursor: string | null };
}

/** C-003：取游标稳定的请求摘要页，默认 40 条；失败抛 `timeline_failed_<status>`。 */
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

/** C-008 归档预览：只读的一次计划，不写 membership 行。 */
export interface MediaArchivePreview {
  mediaVersionId: string;
  targetProjectId: string;
  targetScopeId: string;
  /** 这次归档会不会新增挂接行；已有挂接时为 false。 */
  newMembership: boolean;
  /** 恒为 true：只加挂接，不复制媒体字节。 */
  noByteCopy: boolean;
  /** 一并要登记血统的版本 ID 列表。 */
  lineageVersionIds: string[];
}

/** C-008 归档提交的结果。 */
export interface MediaArchiveCommit {
  mediaVersionId: string;
  targetScopeId: string;
  /** 落库的挂接行 ID。 */
  membershipId: string;
  /** 命中幂等而复用了已存在的挂接时为 true。 */
  reused: boolean;
  /** 本次登记的血统条数。 */
  lineageCommitted: number;
}

/**
 * C-008 第一步：读一次「某版本 → 某项目」的归档计划，只读不写。
 *
 * 404（目标项目不可见或已删、版本不可见）会抛 `archive_preview_failed_404`；2xx 但响应体没有 `preview`
 * 也抛错，避免调用方拿到 undefined 继续往下走。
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

/** C-008 第二步：幂等提交（重放时 `reused=true`）；失败抛 `archive_commit_failed_<status>`。 */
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

// ── D-011 作用域感知上传与授权媒体下载 ───────────────────────────────────────

/** 上传响应里已存的一个版本（`POST /api/creation/assets/upload`）。 */
export interface CreationUploadedVersion {
  id: string;
  name: string;
  /** 文件大小，单位：字节。 */
  size: number;
  /** MIME 类型。 */
  type: string;
  mediaKind: string;
  /** 命中已存在的相同版本而复用时为 true。 */
  reused: boolean;
}

/** 上传响应里被拒绝的一个文件——按文件上报，不抛错。 */
export interface CreationUploadFailure {
  /** 稳定错误码，供界面映射文案。 */
  error: string;
  name: string;
}

/** 上传结果：每个文件要么是一个已存版本，要么是一条拒绝原因。 */
export type CreationUploadResult = CreationUploadedVersion | CreationUploadFailure;

/** 用有没有 `id` 区分「已存版本」与「被拒项」。 */
export function isUploadedVersion(result: CreationUploadResult): result is CreationUploadedVersion {
  return typeof (result as CreationUploadedVersion).id === "string";
}

/**
 * D-011：创作首页的作用域感知上传。
 *
 * 服务端自己解析用户与作用域（项目作用域走 `requireProject`，私人作用域取会话），所以客户端只发作用域
 * 选择与文件，绝不发 `userId`。multipart 的 Content-Type 留给浏览器带 boundary，错误体保持结构化。
 * 没有文件时直接返回空数组，不发请求；单个文件被拒由返回值逐个报告。
 * 整批失败优先抛响应体里的稳定错误码（`payload_too_large` / `invalid_scope` / `not_found` /
 * `too_many_files` 等，见上传路由的码表）；body 缺 `error` 字段时回落 `upload_failed_<status>`。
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
  const result = await requestJson<{ versions?: CreationUploadResult[] }, { error?: string }>(
    "/api/creation/assets/upload",
    { method: "POST", body: form },
  );
  if (!result.ok) {
    throw new Error(result.failure.body?.error || `upload_failed_${result.failure.status}`);
  }
  return result.data.versions ?? [];
}

/**
 * 授权媒体入口 `GET /api/media-versions/[id]`（服务端校验属主或有效挂接）。
 *
 * 预览与下载共用这一个 URL owner，候选媒体不能绕过它去用裸存储路径取（D-011）。
 */
export function mediaVersionUrl(versionId: string): string {
  return `/api/media-versions/${encodeURIComponent(versionId)}`;
}

/** 候选版本的稳定下载名：不带扩展名，形如 `<类型>-<序号>-<版本 ID>`，序号从 1 开始显示。 */
export function candidateDownloadFilename(input: {
  mediaKind: string | null;
  ordinal: number;
  mediaVersionId: string;
}): string {
  const kind = input.mediaKind?.trim() || "media";
  return `${kind}-${input.ordinal + 1}-${input.mediaVersionId}`;
}

/**
 * D-011 下载：用程序化 anchor 走授权入口，让候选按钮「下载」而不是导航过去。
 *
 * 同源 `download` 因此仍落在授权路由上，不需要新增任何静态服务路径；用完即移除 anchor。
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
 * 永久删除一个候选输出（2026-09-25 加的卡片角标删除按钮）。
 *
 * 没有软删、界面也不提供恢复；失败抛 `delete_failed_<status>`。
 */
export async function deleteGenerationOutput(outputId: string): Promise<void> {
  const result = await requestJson<{ deleted: true }>(
    `/api/generations/outputs/${encodeURIComponent(outputId)}`,
    { method: "DELETE" },
  );
  if (!result.ok) throw new Error(`delete_failed_${result.failure.status}`);
}
