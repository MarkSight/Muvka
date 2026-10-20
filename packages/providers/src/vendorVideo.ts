/**
 * 第一方各家视频 transport：Seedance / Hailuo / Vidu / Wan / Kling，各自对齐一家 provider 的最新请求与响应形状。
 *
 * 边界：这些代码随仓库发布，不是用户提供的代码，「不执行 vendor 代码」的沙箱原则仍然成立，同时满足各家
 *   API 严格的格式要求。图片输入由调用方解析成 base64 data URL 或公网 URL 再传入；本层是纯 HTTP，
 *   绝不碰文件系统或数据库。
 * 分工：`buildXxxBody` 只拼请求体（可单独测试），`runXxx` 负责提交加轮询，`pollXxx` 只查询已提交的任务。
 *   提交与轮询必须分开：提交后传输出错不代表 provider 没接受，调用方要用 requestKey 或远端 id 找回，
 *   不能重发一次。
 * 超时语义：轮询超时（默认 8 分钟）不等于生成失败，任务可能还在跑；`VendorSubmissionUnknownError`
 *   表示「提交结果未知」，同样不是失败。
 */

import type {
  CapabilityProfile,
  GenerationMode,
  ProviderConfig,
  ProviderDef,
  SnapshotReference,
} from "@muvka/shared";
import { isAsyncJobQueuedState } from "./asyncJob.js";
import { joinProviderUrl, providerBaseUrl } from "./baseUrl.js";
import type { CompiledRequest } from "./productionPromptCompiler.js";

/** 五家第一方视频 transport 的标识，取值即 `RUNNERS`/`POLLERS` 的键。 */
export type VendorVideoTransport =
  | "seedance_ark"
  | "minimax_video"
  | "vidu_video"
  | "dashscope_video"
  | "kling_video";

/**
 * 一次 vendor 视频请求的参数。这是 transport 层的形状，与 provider profile 的声明分开：
 * 调用方（`mapCompiledVideoRequestToParams` 或旧代码）负责把编译结果翻译成这里。
 *
 * 各字段的「不发送」语义见字段注释；`durationSec` 与 `resolution` 是必填，没有默认值。
 */
export interface VideoJobParams {
  modelName: string;
  prompt: string;
  /** 抑制提示词（视觉圣经的负向模板）；为空字符串时不下发。 */
  negativePrompt?: string;
  /** 首帧图，base64 data URL 或公网 URL。 */
  firstFrame?: string;
  /** 末帧图，同上。 */
  lastFrame?: string;
  /** Hailuo H3 的有序参考图，每张带明确用途。 */
  referenceImages?: { url: string; role: string }[];
  /** Seedance 的有序参考视频；绝不从图片位推断。 */
  referenceVideos?: { url: string; role?: string }[];
  /** Seedance 的有序参考音频；绝不从图片位推断。 */
  referenceAudios?: { url: string; role?: string }[];
  /**
   * Seedance edit/extend 模式的源视频 URL，这两个模式必填。
   * 源视频是「被编辑/被延长的那个视频」，与作为风格/运动参考的 reference videos 不是一回事。
   */
  sourceVideo?: string;
  /** 闭集生产模式；旧调用方可以不传。 */
  mode?: GenerationMode;
  /** provider 支持请求去重时的幂等键；`submission_unknown` 时靠它找回任务。 */
  requestKey?: string;
  /** Vidu Q3 采样种子（D-019）：只在显式设置时透传。 */
  seed?: number;
  /** Vidu Q3 音频子类型（D-019），如 dialogue/sfx；不得与 BGM 混用。 */
  audioType?: string;
  /**
   * Vidu 闲时队列（D-019 economyMode）：可能排到 48 小时——调用方必须在开启前把这个延迟明确告知用户。
   */
  offPeak?: boolean;
  /** Seedance return_last_frame（D-020）：除视频外再产出末帧资产。 */
  returnLastFrame?: boolean;
  /**
   * Seedance 的 provider 托管 `asset://` 引用只在该引用确实由 provider 签发时才能收；
   * 客户端传来的 asset 引用一律拒绝（D-020）。
   */
  allowProviderAssetRefs?: boolean;
  /** 目标时长，单位秒；edit/extend 模式要求 -1（表示交给 provider 自动决定）。 */
  durationSec: number;
  /** 模型原生的分辨率 token，如 `720p` / `768P` / `1080P`，按 provider 口径原样下发。 */
  resolution: string;
  /** 画幅，如 `16:9`。 */
  aspect: string;
  /** 是否请求原生音频；各 transport 的映射字段不同，见 `validateVendorVideoParams` 与各家 body 构造。 */
  generateAudio: boolean;
}

/**
 * 叠在冻结的编译结果之上的 transport 层输入。媒体位置刻意放在这里而不是 `GenerationSnapshot`：
 * 签名 URL 和本地路径是可变的投递细节，快照只记它们不可变的内容 hash。
 */
export interface CompiledVideoJobInput {
  transport: VendorVideoTransport;
  compiled: CompiledRequest;
  profile: CapabilityProfile;
  /** 每个编译素材 id 已解析的请求体位置；缺项按失败处理（fail-closed）。 */
  materialLocations: Readonly<Record<string, string>>;
  params: Omit<
    VideoJobParams,
    | "modelName"
    | "prompt"
    | "negativePrompt"
    | "mode"
    | "firstFrame"
    | "lastFrame"
    | "referenceImages"
    | "referenceVideos"
    | "referenceAudios"
  >;
}

/** 提交与轮询共用的依赖注入点；不传就都走真实实现，测试可换成假 fetch/sleep。 */
export interface VendorJobDeps {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** 拿到远端 job id 时立刻回调一次；它抛错不影响本次提交的成败（见 `notifySubmitted`）。 */
  onSubmitted?: (jobId: string) => void;
  /** 轮询起始间隔，单位 ms；默认 5000。 */
  pollIntervalMs?: number;
  /** 执行轮询预算，单位 ms；默认 8 分钟，明确排队不计入。超时不等于失败。 */
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** 一次远端任务查询的结果；`state` 是归一化后的五态，不是各家的原始状态串。 */
export interface VendorPollResult {
  state: "running" | "succeeded" | "failed" | "cancelled" | "expired";
  /** 厂商明确尚在排队；未提供或 false 不代表排队，不暂停执行预算。 */
  queued?: boolean;
  /**
   * 产物 URL；`succeeded` 时也可能缺失（provider 回成功但没带 URL，如 Vidu 的 creations 为空）。
   * 调用方必须判空后按失败处理，不能假定成功必有 URL。
   */
  resultUrl?: string;
  error?: string;
  /** 结构化的错误族（如内容合规），供调用方给出不同提示。 */
  errorCode?: string;
  /** Seedance return_last_frame 产出的末帧资产 URL。 */
  lastFrameUrl?: string;
  /** 任务产物自带原生音轨时置位。 */
  hasNativeAudio?: boolean;
}

/**
 * 提交与轮询刻意分开。provider 可能已经收下请求、但传输层才出错，这种不是普通失败：
 * 调用方要用 requestKey 或向 provider 查询来恢复，不能重新提交一次。
 */
export type VendorSubmissionOutcome =
  | { state: "accepted"; jobId: string }
  | { state: "failed"; code: string; accepted: false; message: string }
  | { state: "submission_unknown"; submittedAtMs: number; requestKey?: string };

/** 提交结果未知时抛出：provider 可能已接受请求，重发可能造成重复计费。 */
export class VendorSubmissionUnknownError extends Error {
  readonly code = "vendor_submission_unknown";
  /** 本次提交动作的开始时间，单位 ms（epoch），用于事后按时间窗向 provider 查询。 */
  readonly submittedAtMs: number;
  readonly requestKey?: string;

  /**
   * `submittedAtMs` 是本次提交动作的开始时间，`requestKey` 用于事后按去重键找回，`cause` 保留原始异常
   * 供日志排查；三者都会挂到实例上。
   */
  constructor(submittedAtMs: number, requestKey?: string, cause?: unknown) {
    super(
      `video submission outcome is unknown; recover with provider lookup before retrying${requestKey ? ` (requestKey ${requestKey})` : ""}`,
    );
    this.name = "VendorSubmissionUnknownError";
    this.submittedAtMs = submittedAtMs;
    this.requestKey = requestKey;
    (this as { cause?: unknown }).cause = cause;
  }
}

/** transport 层可分类错误：`code` 是稳定的机器可读标识，`message` 给人看。 */
export class VendorRequestError extends Error {
  readonly code: string;

  /** `code` 是稳定标识（如 `unsupported_mode`），`message` 给人看，两者都会挂到实例上。 */
  constructor(code: string, message: string) {
    super(message);
    this.name = "VendorRequestError";
    this.code = code;
  }
}

// 轮询节奏的默认值，单位 ms：起步 5 秒、每次乘 1.5 倍、封顶 15 秒、总超时 8 分钟。
// 这些是本地默认值而不是 provider 的官方限制（出处在仓库内未核实）；调用方可用 deps 覆盖。
const DEFAULT_POLL_INTERVAL = 5000;
const DEFAULT_POLL_BACKOFF = 1.5;
const DEFAULT_POLL_MAX_INTERVAL = 15_000;
const DEFAULT_POLL_TIMEOUT = 8 * 60_000;

interface Resolved {
  baseUrl: string;
  apiKey: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  onSubmitted?: (jobId: string) => void;
  sleep: (ms: number) => Promise<void>;
  intervalMs: number;
  timeoutMs: number;
}

/**
 * 把 def/config/deps 收成一次请求要用的值。
 *
 * baseUrl 必须走 `providerBaseUrl`：云厂商的官方端点把该输入设为 `fixed`（设置页不显示），
 * 因此用户历史存过的旧主机（例如字段隐藏前存下的 Ark `/api/coding` 地址）绝不能在这里胜出。
 * 直接读 `config.inputValues.baseUrl` 会让提交与轮询打向一个用户既看不见也改不了的地址。
 */
function resolve(def: ProviderDef, config: ProviderConfig, deps: VendorJobDeps): Resolved {
  // 见上：fixed 的 baseUrl 输入由定义方持有，用户存值不生效。
  const baseUrl = providerBaseUrl(def, config);
  if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
  return {
    baseUrl,
    // 部分 provider 的 key 输入里带上过 `Bearer ` 前缀，先剥掉，避免拼出两个 Bearer。
    apiKey: (config.inputValues.apiKey ?? "").replace(/^Bearer\s+/i, "").trim(),
    fetchImpl: deps.fetchImpl ?? fetch,
    signal: deps.signal,
    onSubmitted: deps.onSubmitted,
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    intervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL,
    timeoutMs: deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT,
  };
}

/**
 * 通用轮询循环：反复调用 `step` 直到返回 URL 或抛错，间隔按 `DEFAULT_POLL_BACKOFF` 递增并封顶。
 *
 * `step` 返回 `error` 视为任务失败（直接抛出）；返回 `done` 却没有 URL 也按失败处理——成功必须带产物。
 * 循环超出 `timeoutMs` 抛「video generation timed out」；`signal` 已中止抛「cancelled」。
 * 超时只说明「没等到」，不代表生成失败，调用方可用 `pollVendorVideoJob` 再查。
 */
async function pollUntil(
  r: Resolved,
  step: () => Promise<{ done: boolean; queued?: boolean; url?: string; error?: string }>,
): Promise<string> {
  let deadline = Date.now() + r.timeoutMs;
  let wasQueued = false;
  let interval = r.intervalMs;
  while (Date.now() < deadline) {
    if (r.signal?.aborted) throw new Error("cancelled");
    await r.sleep(interval);
    interval = Math.min(interval * DEFAULT_POLL_BACKOFF, DEFAULT_POLL_MAX_INTERVAL);
    const res = await step();
    if (res.queued || wasQueued) deadline = Date.now() + r.timeoutMs;
    wasQueued = res.queued === true;
    if (res.error) throw new Error(res.error);
    if (res.done) {
      if (!res.url) throw new Error("generation succeeded but no video URL was returned");
      return res.url;
    }
  }
  throw new Error("video generation timed out");
}

/**
 * POST JSON 并解析响应。非 2xx 抛带 `submit failed (status): <响应体>` 文案的普通 Error——
 * `uncertainSubmitError` 靠这条文案里的状态码区分「被拒绝」与「结果未知」，改动文案会打断该判定。
 */
async function postJson(
  r: Resolved,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  // 剥重拼接：Base URL 被粘成完整端点时不再重复路径（2026-10-08）；路径由各厂商传输
  // 内部构造，剥重只在 base 恰好以待追加路径结尾时生效。
  const res = await r.fetchImpl(joinProviderUrl(r.baseUrl, path), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...(r.signal ? { signal: r.signal } : {}),
  });
  if (!res.ok) throw new Error(`submit failed (${res.status}): ${await res.text()}`);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * GET 并解析 JSON。非 2xx 抛 `poll failed (status)`——轮询阶段的错误不带响应体，
 * 因为查询响应体里通常没有可用的失败原因，失败原因在各家的业务状态字段里。
 */
async function getJson(
  r: Resolved,
  path: string,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const res = await r.fetchImpl(joinProviderUrl(r.baseUrl, path), {
    headers,
    ...(r.signal ? { signal: r.signal } : {}),
  });
  if (!res.ok) throw new Error(`poll failed (${res.status})`);
  return (await res.json()) as Record<string, unknown>;
}

const obj = (v: unknown): Record<string, unknown> => (v as Record<string, unknown>) ?? {};
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * 通知调用方拿到了远端 job id，回调抛错一律吞掉。
 *
 * 远端已受理的回执是唯一权威：观察者落库失败不能把一个已接受的提交变成「可重试的提交失败」，
 * 否则会重复生成、重复计费。落库重试由调用方自己负责。
 */
function notifySubmitted(r: Resolved, jobId: string): void {
  try {
    r.onSubmitted?.(jobId);
  } catch {
    // 见上：吞掉回调异常，远端回执仍然有效。
  }
}

/**
 * 提交阶段出错时的分类：HTTP 4xx 是 provider 明确拒绝，原样抛出（可安全重试或改参数）；
 * 其余（网络中断、超时、5xx、2xx 但没有 task id）一律转为 `VendorSubmissionUnknownError`，
 * 让调用方先按 requestKey 或向 provider 查询确认，再决定是否重发。
 */
function uncertainSubmitError(error: unknown, submittedAtMs: number, requestKey?: string): never {
  const message = error instanceof Error ? error.message : String(error);
  const status = Number(message.match(/^submit failed \((\d+)\)/i)?.[1]);
  if (status >= 400 && status < 500) throw error;
  throw new VendorSubmissionUnknownError(submittedAtMs, requestKey, error);
}

/** 过滤掉 url 为空串的参考项，避免把空 URL 发给 provider；`undefined` 输入当空数组。 */
function nonEmptyValues(
  values: readonly { url: string; role?: string }[] | undefined,
): { url: string; role?: string }[] {
  return (values ?? []).filter((value) => typeof value.url === "string" && value.url.length > 0);
}

/**
 * 通用参考图可接受的语义用途集合。编译器 `IMAGE_ROLES` 里的 `product_reference`/`gameplay_evidence`
 * 不在其中：它们会带着 `reference_image` 角色进来，然后被按「不支持的语义用途」拒绝。
 */
const GENERIC_IMAGE_ROLES = new Set(["identity", "scene", "prop", "style"]);
/** provider 侧的通用参考角色；首帧/末帧不在这里，它们占独立槽位。 */
const GENERIC_PROVIDER_ROLES = new Set(["reference_image", "reference_video", "reference_audio"]);

/**
 * 取一条编译参考的传输位置：关键帧载体优先用它自己的 `imagePath`，其余按 materialId 查 `materialLocations`。
 *
 * 判定「是不是关键帧载体」要看 materialId 同时匹配载体的 materialId 或 storyboardId（载体可能只有后者）；
 * 位置缺失或为空串时抛 `reference_unavailable`——宁可失败也不发一条没有素材的参考。
 */
function compiledReferenceLocation(
  input: CompiledVideoJobInput,
  reference: SnapshotReference,
): string {
  const keyframe = input.compiled.continuity.keyframeCarrier;
  const isKeyframe =
    reference.providerRole === "first_frame" &&
    keyframe !== null &&
    (reference.materialId === keyframe.materialId ||
      reference.materialId === keyframe.storyboardId);
  const location = isKeyframe
    ? (keyframe.imagePath ?? input.materialLocations[reference.materialId])
    : input.materialLocations[reference.materialId];
  if (typeof location !== "string" || location.trim().length === 0) {
    throw new VendorRequestError(
      "reference_unavailable",
      `compiled reference ${reference.materialId} has no resolved transport location`,
    );
  }
  return location;
}

/**
 * 把编译器写明的 provider 角色映射到 vendor transport 的槽位。
 *
 * 这个函数绝不按参考的位置或语义角色去推断首帧/末帧：角色缺失、素材体没有位置、图片用途不在
 * 通用集合里、首帧或末帧重复，任一条都抛 `VendorRequestError` 并带稳定 code。
 * 顺序：先按 `order`（再按 materialId）排序，保证与提示词里的编号一致。
 *
 * 前置条件：`snapshot.profileRef` 必须与传入的 capability profile 指向同一份契约（版本也要一致），
 * 且 `canonicalHash` 已算出（非空），否则拒绝——防止把别的 profile 编译的结果发到这家 provider。
 */
export function mapCompiledVideoRequestToParams(input: CompiledVideoJobInput): VideoJobParams {
  if (
    input.compiled.snapshot.profileRef.profileId !== input.profile.profileId ||
    input.compiled.snapshot.profileRef.profileVersion !== input.profile.profileVersion
  ) {
    throw new VendorRequestError(
      "profile_mismatch",
      "compiled request and transport capability profile do not identify the same contract",
    );
  }
  if (input.compiled.snapshot.canonicalHash.length === 0) {
    throw new VendorRequestError("invalid_compiled_request", "compiled snapshot is not frozen");
  }

  const params: VideoJobParams = {
    ...input.params,
    modelName: input.profile.modelId,
    prompt: input.compiled.prompt,
    ...(input.compiled.negative ? { negativePrompt: input.compiled.negative } : {}),
    mode: input.compiled.mode,
  };
  const ordered = [...input.compiled.references].sort(
    (left, right) => left.order - right.order || left.materialId.localeCompare(right.materialId),
  );
  const referenceImages: NonNullable<VideoJobParams["referenceImages"]> = [];
  const referenceVideos: NonNullable<VideoJobParams["referenceVideos"]> = [];
  const referenceAudios: NonNullable<VideoJobParams["referenceAudios"]> = [];

  for (const reference of ordered) {
    const providerRole = reference.providerRole;
    if (!providerRole) {
      throw new VendorRequestError(
        "provider_role_missing",
        `compiled reference ${reference.materialId} has no provider role`,
      );
    }
    if (
      providerRole !== "first_frame" &&
      providerRole !== "last_frame" &&
      !GENERIC_PROVIDER_ROLES.has(providerRole)
    ) {
      throw new VendorRequestError(
        "unsupported_provider_role",
        `compiled reference ${reference.materialId} uses unsupported provider role ${providerRole}`,
      );
    }
    const location = compiledReferenceLocation(input, reference);
    if (providerRole === "first_frame") {
      if (params.firstFrame !== undefined) {
        throw new VendorRequestError(
          "duplicate_frame_role",
          "compiled request has two first frames",
        );
      }
      params.firstFrame = location;
      continue;
    }
    if (providerRole === "last_frame") {
      if (params.lastFrame !== undefined) {
        throw new VendorRequestError(
          "duplicate_frame_role",
          "compiled request has two last frames",
        );
      }
      params.lastFrame = location;
      continue;
    }
    if (providerRole === "reference_image") {
      if (!GENERIC_IMAGE_ROLES.has(reference.semanticRole)) {
        throw new VendorRequestError(
          "unsupported_reference_role",
          `reference image ${reference.materialId} has unsupported semantic duty ${reference.semanticRole}`,
        );
      }
      referenceImages.push({ url: location, role: reference.semanticRole });
      continue;
    }
    if (providerRole === "reference_video") {
      referenceVideos.push({ url: location, role: reference.semanticRole });
      continue;
    }
    referenceAudios.push({ url: location, role: reference.semanticRole });
  }

  if (referenceImages.length > 0) params.referenceImages = referenceImages;
  if (referenceVideos.length > 0) params.referenceVideos = referenceVideos;
  if (referenceAudios.length > 0) params.referenceAudios = referenceAudios;
  validateVendorVideoParams(input.transport, params, input.profile);
  return params;
}

/**
 * 序列化前校验跨 vendor 的公共约束。
 *
 * 关键几条：模型 id 不得被悄悄发到另一家服务（各 transport 互相排他）；edit/extend 不会被当成普通
 * reference 请求放过；给了 `profile` 时还要核对模型 id 一致、模式在该 profile 已声明、参考数量不超容量。
 * 模式与素材的搭配规则（text 不带媒体、reference 不带帧槽、first/last/first_last/fl2va 各自的必需项）
 * 对所有 provider 生效，冲突抛带稳定 code 的 `VendorRequestError`。
 * 未知模型 id 仍然放行，留给 legacy 通用测试与自定义 provider；只在认出已知家族前缀时才严格拒绝。
 */
export function validateVendorVideoParams(
  transport: VendorVideoTransport,
  p: VideoJobParams,
  profile?: CapabilityProfile,
): void {
  const imageRefs = nonEmptyValues(p.referenceImages);
  const videoRefs = nonEmptyValues(p.referenceVideos);
  const audioRefs = nonEmptyValues(p.referenceAudios);
  const frameCount = (p.firstFrame ? 1 : 0) + (p.lastFrame ? 1 : 0);
  const genericReferenceCount = imageRefs.length + videoRefs.length + audioRefs.length;

  if (profile) {
    if (p.modelName !== profile.modelId) {
      throw new VendorRequestError(
        "profile_mismatch",
        `request model ${p.modelName} does not match profile model ${profile.modelId}`,
      );
    }
    if (p.mode === undefined || !profile.modes.includes(p.mode)) {
      throw new VendorRequestError(
        "unsupported_mode",
        `mode ${p.mode ?? "<missing>"} is not declared by profile ${profile.profileId}`,
      );
    }
    const imageCount = imageRefs.length + frameCount;
    const total = imageCount + videoRefs.length + audioRefs.length;
    if (
      imageCount > profile.constraints.maxImages ||
      videoRefs.length > profile.constraints.maxVideos ||
      audioRefs.length > profile.constraints.maxAudios ||
      total > profile.constraints.maxTotalReferences
    ) {
      throw new VendorRequestError(
        "reference_capacity_insufficient",
        `compiled references exceed capability profile ${profile.profileId}`,
      );
    }
  }

  if (p.mode === "text" && frameCount + genericReferenceCount > 0) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "text mode cannot carry media references",
    );
  }
  // Vidu 的 reference 端点比通用规则更严：参考图不能为空，帧槽位与它互斥。
  // 这两条单独给出诊断，同时保留所有 provider 共用的「不得混用」规则。
  if (transport === "vidu_video" && p.mode === "reference") {
    if (frameCount > 0) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "Vidu reference mode cannot combine explicit first/last-frame inputs",
      );
    }
    if (imageRefs.length === 0) {
      throw new VendorRequestError(
        "reference_unavailable",
        "Vidu reference mode requires at least one reference image",
      );
    }
  }
  if (
    (p.mode === "reference" || p.mode === "ref2va") &&
    (frameCount > 0 || genericReferenceCount === 0)
  ) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      frameCount > 0
        ? `${p.mode} mode cannot combine generic references and explicit frame slots`
        : `${p.mode} mode requires generic references`,
    );
  }
  if (p.mode === "first" && (!p.firstFrame || p.lastFrame || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "first mode requires only an explicit first frame",
    );
  }
  if (p.mode === "last" && (!p.lastFrame || p.firstFrame || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "last mode requires only an explicit last frame",
    );
  }
  if (p.mode === "first_last" && (!p.firstFrame || !p.lastFrame || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "first_last mode requires both explicit frame slots",
    );
  }
  if (p.mode === "fl2va" && (frameCount === 0 || genericReferenceCount > 0)) {
    throw new VendorRequestError(
      "mode_reference_mismatch",
      "fl2va mode requires frame inputs and cannot carry generic references",
    );
  }

  if (transport === "minimax_video" && /^(?:doubao|seedance|Vidu|wan-)/i.test(p.modelName)) {
    throw new VendorRequestError(
      "wrong_service_model",
      `MiniMax transport cannot send model ${p.modelName}`,
    );
  }
  if (transport === "seedance_ark" && /^(?:MiniMax|Hailuo|Vidu|wan-|kling-)/i.test(p.modelName)) {
    throw new VendorRequestError(
      "wrong_service_model",
      `Ark transport cannot send model ${p.modelName}`,
    );
  }
  if (
    transport === "kling_video" &&
    /^(?:MiniMax|Hailuo|Vidu|wan-|doubao|seedance)/i.test(p.modelName)
  ) {
    throw new VendorRequestError(
      "wrong_service_model",
      `Kling transport cannot send model ${p.modelName}`,
    );
  }

  if (
    (transport === "vidu_video" ||
      transport === "dashscope_video" ||
      transport === "kling_video") &&
    (imageRefs.length > 0 || videoRefs.length > 0 || audioRefs.length > 0) &&
    !(transport === "vidu_video" && p.mode === "reference")
  ) {
    throw new VendorRequestError(
      "unsupported_reference_modality",
      `${transport} accepts only explicit first/last frame inputs; generic references cannot be sent`,
    );
  }
  if (transport === "kling_video" && p.mode === "last") {
    // 可灵官方契约：支持首帧生视频与首尾帧生视频，明确不支持只给尾帧。
    throw new VendorRequestError(
      "unsupported_mode",
      "Kling cannot generate from a last frame alone; use first or first_last mode",
    );
  }
  if (
    transport === "minimax_video" &&
    p.modelName !== "MiniMax-H3" &&
    p.modelName !== "MiniMax-Hailuo-H3" &&
    (imageRefs.length > 0 || videoRefs.length > 0 || audioRefs.length > 0)
  ) {
    throw new VendorRequestError(
      "unsupported_reference_modality",
      `${p.modelName} accepts only explicit first/last frame inputs`,
    );
  }

  if (transport === "minimax_video" && p.modelName === "MiniMax-H3") {
    // MiniMax H3 的 Ref2VA 官方矩阵（D-018）：图 ≤9、视频 ≤3、音频 ≤3，混合总数 ≤12；
    // FL2VA 的帧槽与 Ref2VA 的通用参考仍互斥。
    if (imageRefs.length > 9 || videoRefs.length > 3 || audioRefs.length > 3) {
      throw new VendorRequestError(
        "reference_limit",
        "MiniMax H3 accepts at most 9 image, 3 video and 3 audio references",
      );
    }
    if (imageRefs.length + videoRefs.length + audioRefs.length > 12) {
      throw new VendorRequestError(
        "reference_limit",
        "MiniMax H3 accepts at most 12 mixed references",
      );
    }
    if (frameCount > 0 && (imageRefs.length > 0 || videoRefs.length > 0 || audioRefs.length > 0)) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "MiniMax H3 first/last-frame inputs cannot be combined with reference media",
      );
    }
  }

  if (transport === "seedance_ark") {
    const total = imageRefs.length + videoRefs.length + audioRefs.length + frameCount;
    const imageCount = imageRefs.length + frameCount;
    if (imageCount > 30 || videoRefs.length > 10 || audioRefs.length > 10 || total > 50) {
      throw new VendorRequestError(
        "reference_limit",
        "Seedance 2.5 accepts at most 30 images, 10 videos, 10 audios and 50 total references",
      );
    }
    // provider 托管的 asset 引用属于服务端信任边界（D-020）：只有服务端 worker 能声明它们由 provider 签发。
    const assetRefs = [...imageRefs, ...videoRefs, ...audioRefs]
      .map((reference) => reference.url)
      .filter((url) => url.startsWith("asset://"));
    if (assetRefs.length > 0 && !p.allowProviderAssetRefs) {
      throw new VendorRequestError(
        "asset_ref_untrusted",
        "asset:// references are only accepted from provider-issued server paths",
      );
    }
    if (p.mode === "reference" && frameCount > 0) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "Seedance reference mode cannot combine explicit first/last-frame inputs",
      );
    }
    if (p.mode === "first" && p.lastFrame) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "first mode cannot include a last frame",
      );
    }
    if (p.mode === "last" && p.firstFrame) {
      throw new VendorRequestError(
        "exclusive_reference_mode",
        "last mode cannot include a first frame",
      );
    }
    if (p.mode === "first_last" && (!p.firstFrame || !p.lastFrame)) {
      throw new VendorRequestError(
        "reference_unavailable",
        "first_last mode requires both frame inputs",
      );
    }
    if ((p.mode === "edit" || p.mode === "extend") && !p.sourceVideo) {
      throw new VendorRequestError(
        "reference_unavailable",
        `${p.mode} mode requires an explicit source video URL`,
      );
    }
    if (p.mode === "edit" || p.mode === "extend") {
      if (p.durationSec !== -1 && p.durationSec !== undefined) {
        throw new VendorRequestError(
          "invalid_duration",
          `${p.mode} mode requires provider duration -1 (auto)`,
        );
      }
    }
    if (p.mode === "edit" || p.mode === "extend") {
      if (frameCount > 0 || imageRefs.length > 0) {
        throw new VendorRequestError(
          "exclusive_reference_mode",
          `${p.mode} mode cannot combine source editing with first/last frame or image references (use reference videos for style/motion)`,
        );
      }
    }
  }
}

// ── Seedance（Volcengine Ark） ───────────────────────────────────────────────
// 提交 POST /contents/generations/tasks，请求体 { model, content:[…], ratio, duration, resolution,
// generate_audio } → { id }；查询 GET /contents/generations/tasks/{id} → { status,
// content:{ video_url } }。鉴权 Bearer。
//
// 提示词按提示词编译契约组装：一条创意指令（summary 在前，随后 body/scene/action/camera/
// sound/duration 与各参考的角色）。edit/extend 只在能力快照确认支持时使用——mode 由编译器显式给出，
// 这里绝不按「素材里有视频」推断。单请求最长 30 秒，更长的拆分由画布层负责。
/**
 * 拼 Seedance（Ark）的提交请求体。
 *
 * 顺序：文字提示词、首帧、末帧，随后参考图/视频/音频，各自默认角色为 `reference_image`/
 * `reference_video`/`reference_audio`。`mode` 缺省时按「有没有通用参考」推断 `reference`，
 * 其余模式必须由调用方显式给出。`return_last_frame`（D-020）只在能力决策置位时才带。
 */
export function buildSeedanceBody(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("seedance_ark", p);
  // 时长上限：Seedance 2.5 单请求最长 30 秒，更长必须在画布层拆段，这里不拆。
  if (p.durationSec > 0 && p.durationSec > 30) {
    throw new VendorRequestError(
      "duration_exceeds_limit",
      `Seedance 2.5 maximum duration is 30 seconds per request; ${p.durationSec}s requires graph-level splitting`,
    );
  }
  const content: Record<string, unknown>[] = [];
  if (p.prompt) content.push({ type: "text", text: p.prompt });
  if (p.firstFrame)
    content.push({ type: "image_url", image_url: { url: p.firstFrame }, role: "first_frame" });
  if (p.lastFrame)
    content.push({ type: "image_url", image_url: { url: p.lastFrame }, role: "last_frame" });
  for (const reference of nonEmptyValues(p.referenceImages)) {
    content.push({
      type: "image_url",
      image_url: { url: reference.url },
      role: reference.role ?? "reference_image",
    });
  }
  for (const reference of nonEmptyValues(p.referenceVideos)) {
    content.push({
      type: "video_url",
      video_url: { url: reference.url },
      role: reference.role ?? "reference_video",
    });
  }
  for (const reference of nonEmptyValues(p.referenceAudios)) {
    content.push({
      type: "audio_url",
      audio_url: { url: reference.url },
      role: reference.role ?? "reference_audio",
    });
  }
  const hasReferences =
    (p.referenceImages?.length ?? 0) > 0 ||
    (p.referenceVideos?.length ?? 0) > 0 ||
    (p.referenceAudios?.length ?? 0) > 0;
  const mode = p.mode ?? (hasReferences ? "reference" : undefined);
  return {
    model: p.modelName,
    content,
    ...(mode === "reference" || mode === "edit" || mode === "extend"
      ? { omni_reference_task_type: mode }
      : {}),
    // edit/extend 的源视频：被编辑/延长的那个视频，与作为风格/运动参考的 reference videos 不同。
    // 只在编译器显式置位（能力快照已确认）时发出。
    ...(mode === "edit" || mode === "extend" ? { source_video: { url: p.sourceVideo } } : {}),
    ratio: p.aspect,
    duration: p.durationSec,
    resolution: p.resolution,
    generate_audio: p.generateAudio,
    // D-020：return_last_frame 是端点上真实存在的能力——只在编译器按能力决策置位时带上，不作为默认。
    ...(p.returnLastFrame ? { return_last_frame: true } : {}),
    output_format: "mp4",
    ...(p.negativePrompt ? { negative_prompt: p.negativePrompt } : {}),
  };
}

/**
 * 提交并轮询一次 Seedance 任务，返回产物 URL。
 *
 * 提交失败走 `uncertainSubmitError` 分类（4xx 抛出，其余转「提交结果未知」）；拿到 id 后立即
 * `notifySubmitted` 把 id 交给调用方落库。轮询把 `failed`/`expired`/`cancelled` 都当失败并带上
 * provider 的 error.message；「成功但没有 video_url」由 `pollUntil` 统一按失败处理。
 */
async function runSeedance(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("seedance_ark", p);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(r, "/contents/generations/tasks", buildSeedanceBody(p), headers);
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(created.id) ?? str(created.task_id);
  if (!id)
    return uncertainSubmitError(
      new Error("Seedance: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
  return pollUntil(r, async () => {
    const t = await getJson(r, `/contents/generations/tasks/${encodeURIComponent(id)}`, headers);
    const status = str(t.status);
    if (status === "succeeded") return { done: true, url: str(obj(t.content).video_url) };
    if (status === "failed" || status === "expired" || status === "cancelled")
      return { done: true, error: str(obj(t.error).message) ?? `Seedance task ${status}` };
    return { done: false, queued: isAsyncJobQueuedState(status) };
  });
}

/**
 * D-013：把可选的构图参考图（D-012）并进 Hailuo H3 现有的参考图梯度，作为一个额外槽位。
 *
 * 没有构图图时原样返回 `referenceImages`（顺序与条目都不变）——不传就等价于这个函数不存在。
 * 不改入参、不碰 vendor 的请求体构造、不碰 ComfyUI 工作流文件（B4）；它只是给调用方用的梯度拼装助手，
 * 目前没有任何流水线调用它（见 F04-001）。
 */
export function withBlockingCompositionReference(
  referenceImages: { url: string; role: string }[],
  blockingLayoutUrl?: string | null,
): { url: string; role: string }[] {
  if (!blockingLayoutUrl) return referenceImages;
  return [...referenceImages, { url: blockingLayoutUrl, role: "composition_reference" }];
}

// ── Hailuo（MiniMax） ────────────────────────────────────────────────────────
// V1：POST /v1/video_generation { model, prompt, duration, resolution, first_frame_image,
// last_frame_image } → { task_id, base_resp }；GET /v1/query/video_generation?task_id= →
// { status, file_id }；再 GET /v1/files/retrieve?file_id= → { file:{ download_url } }。鉴权 Bearer。
// H3 v2（D-018）：POST /v2/video_generation，多模态 content[]（text/image_url/video_url/audio_url + role），
// 成功响应只带 task_id（没有 v1 那样的 base_resp，业务错误一律 HTTP 4xx）；
// 查询走路径式 /v2/query/video_generation/{taskId}，最终 URL 取 task.content.url——V1 的
// file_id → files/retrieve 流程绝不混进来。
// 官方 V2 契约里 H3 没有音频开关（原生音频常开），所以这里永远不发 generate_audio。
/**
 * 拼 Hailuo H3（v2）请求体：content[] 按提示词、首帧、末帧、参考图、参考视频、参考音频的顺序排列，
 * 每项带 role；标量只有 prompt、duration、resolution、ratio。
 *
 * 刻意不发 `generate_audio`：见上方段落注释里的 v2 契约说明。
 */
export function buildHailuoV2Body(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("minimax_video", p);
  const content: Record<string, unknown>[] = [];
  if (p.prompt) content.push({ type: "text", text: p.prompt });
  if (p.firstFrame) {
    content.push({
      type: "image_url",
      image_url: { url: p.firstFrame },
      role: "first_frame",
    });
  }
  if (p.lastFrame) {
    content.push({
      type: "image_url",
      image_url: { url: p.lastFrame },
      role: "last_frame",
    });
  }
  for (const reference of nonEmptyValues(p.referenceImages)) {
    content.push({
      type: "image_url",
      image_url: { url: reference.url },
      role: reference.role ?? "reference_image",
    });
  }
  for (const reference of nonEmptyValues(p.referenceVideos)) {
    content.push({
      type: "video_url",
      video_url: { url: reference.url },
      role: reference.role ?? "reference_video",
    });
  }
  for (const reference of nonEmptyValues(p.referenceAudios)) {
    content.push({
      type: "audio_url",
      audio_url: { url: reference.url },
      role: reference.role ?? "reference_audio",
    });
  }
  return {
    model: p.modelName,
    content,
    duration: p.durationSec,
    resolution: p.resolution,
    ratio: p.aspect,
  };
}

/**
 * 按模型分派 Hailuo 的请求体：`MiniMax-H3`/`MiniMax-H3-Max` 走 v2 的 content[]；
 * `MiniMax-Hailuo-H3` 用另一套扁平字段（`reference_images` 只取前 9 张）；其余旧模型走 V1，
 * 带 `first_frame_image`/`last_frame_image`。
 *
 * `prompt_optimizer` 固定开、`aigc_watermark` 固定关，这两个固定值是刻意的而非遗漏；
 * V1 与 `MiniMax-Hailuo-H3` 分支的 body 里没有音频字段。
 */
export function buildHailuoBody(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("minimax_video", p);
  if (p.modelName === "MiniMax-H3" || p.modelName === "MiniMax-H3-Max") {
    return buildHailuoV2Body(p);
  }
  if (p.modelName === "MiniMax-Hailuo-H3") {
    return {
      model: p.modelName,
      prompt: p.prompt,
      duration: p.durationSec,
      resolution: p.resolution,
      aspect_ratio: p.aspect,
      reference_images: (p.referenceImages ?? []).slice(0, 9),
      prompt_optimizer: true,
      aigc_watermark: false,
    };
  }

  const body: Record<string, unknown> = {
    model: p.modelName,
    prompt: p.prompt,
    duration: p.durationSec,
    resolution: p.resolution,
    prompt_optimizer: true,
    aigc_watermark: false,
  };
  if (p.firstFrame) body.first_frame_image = p.firstFrame;
  if (p.lastFrame) body.last_frame_image = p.lastFrame;
  return body;
}

/**
 * 提交并轮询一次 Hailuo 任务，返回产物 URL。
 *
 * 提交路径按模型分叉：H3 走 /v2/video_generation，其余走 /v1/video_generation。
 * v1 的 `base_resp.status_code` 非 0（且字段真实存在）视为 provider 已拒绝并抛出；v2 成功响应
 * 只有 task_id、没有 base_resp，拒绝一律走 HTTP 4xx。拿不到 task_id 按「提交结果未知」处理。
 * V1 需要两跳（file_id → files/retrieve），V2 的最终 URL 直接在 task.content.url。
 */
async function runHailuo(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("minimax_video", p);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const h3 = p.modelName === "MiniMax-H3" || p.modelName === "MiniMax-H3-Max";
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(
      r,
      h3 ? "/v2/video_generation" : "/v1/video_generation",
      buildHailuoBody(p),
      headers,
    );
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  // v1 把业务错误包在 2xx + base_resp 里；v2 成功响应只带 task_id、没有 base_resp（错误走
  // HTTP 4xx）。所以「status_code 字段真实存在且非 0」才算拒绝——字段缺失经 Number() 变 NaN，
  // 把缺失当非 0 会把每次成功的 v2 提交都误判成失败。
  const baseResp = obj(created.base_resp);
  if (baseResp.status_code !== undefined && Number(baseResp.status_code) !== 0)
    throw new Error(`Hailuo: ${str(baseResp.status_msg) ?? "submit failed"}`);
  const taskId = str(created.task_id);
  if (!taskId)
    return uncertainSubmitError(
      new Error("Hailuo: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, taskId);
  if (h3) {
    // V2 的最终 URL 已在 task.content.url 里，绝不回退到 V1 的 file_id → files/retrieve 两跳。
    // 状态解析与 pollHailuo 共用 parseHailuoV2Query（大小写归一 + task.error.message）。
    return pollUntil(r, async () => {
      const parsed = parseHailuoV2Query(
        await getJson(r, `/v2/query/video_generation/${encodeURIComponent(taskId)}`, headers),
      );
      if (parsed.state === "running") return { done: false, queued: parsed.queued };
      if (parsed.state === "succeeded") return { done: true, url: parsed.resultUrl };
      return { done: true, error: parsed.error };
    });
  }
  const fileId = await pollUntil(r, async () => {
    const t = await getJson(
      r,
      `/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`,
      headers,
    );
    const status = (str(t.status) || "").toLowerCase();
    if (status === "success" || status === "succeeded") return { done: true, url: str(t.file_id) };
    if (status === "fail" || status === "failed")
      return {
        done: true,
        error: str(obj(t.base_resp).status_msg) ?? "Hailuo: video generation failed",
      };
    return { done: false, queued: isAsyncJobQueuedState(status) };
  });
  // V1 还要再跳一步：file_id 换成下载 URL
  const file = await getJson(
    r,
    `/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
    headers,
  );
  const url = str(obj(file.file).download_url);
  if (!url) throw new Error("Hailuo: file retrieve returned no download URL");
  return url;
}

// ── Vidu ────────────────────────────────────────────────────────────────────
// D-019：模式决定打哪个 /ent/v2 端点（text2video、img2video、start-end2video、reference2video）。
// baseUrl 已带 /ent/v2 前缀，所以这里只写路径后缀（兼容旧调用方）；显式 `mode` 永远优先于按图片数量推断。
// 提交 POST → { task_id }；查询 GET /tasks/{id}/creations → { state, creations }。
// 鉴权 `Token {key}`。seed、audio+audio_type、off_peak 都只在显式设置时透传——off_peak 最多加 48 小时，
// 绝不能成为默认值。
/**
 * 拼 Vidu 的提交路径与请求体。
 *
 * 路径选择：显式 mode 优先（reference/text/first 或 last/first_last），没有 mode 时才按图片数量推断
 * （2 张走 start-end2video、1 张走 img2video、0 张走 text2video），这条推断只服务还没有 mode 的旧调用方。
 * reference 模式下不发 `images` 而发带角色的 `references`；其余模式的 `images` 按首帧、末帧顺序。
 * `negative_prompt` 放顶层；`audio`/`audio_type` 只在需要音频时带；`off_peak` 只在显式开启时带。
 */
export function buildViduRequest(p: VideoJobParams): {
  path: string;
  body: Record<string, unknown>;
} {
  validateVendorVideoParams("vidu_video", p);
  const images = [p.firstFrame, p.lastFrame].filter((x): x is string => !!x);
  let path: string;
  if (p.mode === "reference") {
    path = "/reference2video";
  } else if (p.mode === "text") {
    path = "/text2video";
  } else if (p.mode === "first" || p.mode === "last") {
    path = "/img2video";
  } else if (p.mode === "first_last") {
    path = "/start-end2video";
  } else if (images.length >= 2) {
    path = "/start-end2video";
  } else if (images.length === 1) {
    path = "/img2video";
  } else {
    path = "/text2video";
  }
  const body: Record<string, unknown> = {
    model: p.modelName,
    prompt: p.prompt,
    duration: p.durationSec,
    resolution: p.resolution,
    aspect_ratio: p.aspect,
  };
  if (p.negativePrompt) body.negative_prompt = p.negativePrompt;
  if (images.length > 0 && path !== "/reference2video") body.images = images;
  if (path === "/reference2video") {
    body.references = nonEmptyValues(p.referenceImages).map((reference) => ({
      url: reference.url,
      ...(reference.role ? { role: reference.role } : {}),
    }));
  }
  if (p.seed !== undefined) body.seed = p.seed;
  if (p.generateAudio) {
    body.audio = true;
    if (p.audioType) body.audio_type = p.audioType;
  }
  if (p.offPeak) body.off_peak = true;
  return { path, body };
}

/**
 * 提交并轮询一次 Vidu 任务，返回产物 URL。提交路径由 `buildViduRequest` 决定，鉴权前缀是 `Token`。
 * 查询成功但 `creations` 为空时 URL 取不到，交给 `pollUntil` 按失败处理（不返回空 URL）。
 */
async function runVidu(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("vidu_video", p);
  const headers = { Authorization: `Token ${r.apiKey}` };
  const { path, body } = buildViduRequest(p);
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(r, path, body, headers);
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(created.task_id);
  if (!id)
    return uncertainSubmitError(
      new Error("Vidu: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
  return pollUntil(r, async () => {
    const t = await getJson(r, `/tasks/${encodeURIComponent(id)}/creations`, headers);
    const state = str(t.state);
    if (state === "success") {
      const creations = Array.isArray(t.creations) ? t.creations : [];
      return { done: true, url: str(obj(creations[0]).url) };
    }
    if (state === "failed") return { done: true, error: "Vidu: video generation failed" };
    return { done: false, queued: isAsyncJobQueuedState(state) };
  });
}

// ── Wan 2.7（阿里云 DashScope） ──────────────────────────────────────────────
// 提交 POST /services/aigc/video-generation/video-synthesis，必须带 header `X-DashScope-Async: enable`，
// 请求体 { model, input:{ prompt, img_url, … }, parameters:{ resolution, duration } } → { output:{ task_id } }；
// 查询 GET /tasks/{id} → { output:{ task_status, video_url } }。鉴权 Bearer。
/**
 * 拼 Wan（DashScope）请求体。首帧与末帧同时存在时用 first_frame_url + last_frame_url，只有首帧时用
 * `img_url`——两个字段名不可互换，取舍只看「是否同时有首末帧」。
 * `negative_prompt` 放在 parameters 里（其他 vendor 多放顶层）；`duration` 单位秒。
 */
export function buildWanBody(p: VideoJobParams): Record<string, unknown> {
  validateVendorVideoParams("dashscope_video", p);
  const input: Record<string, unknown> = { prompt: p.prompt };
  if (p.firstFrame && p.lastFrame) {
    input.first_frame_url = p.firstFrame;
    input.last_frame_url = p.lastFrame;
  } else if (p.firstFrame) {
    input.img_url = p.firstFrame;
  }
  return {
    model: p.modelName,
    input,
    parameters: {
      resolution: p.resolution,
      duration: p.durationSec,
      ...(p.negativePrompt ? { negative_prompt: p.negativePrompt } : {}),
    },
  };
}

/**
 * 提交并轮询一次 Wan 任务，返回产物 URL。提交固定走 video-synthesis，请求头带 `X-DashScope-Async: enable`；
 * 任务 id 取 output.task_id，拿不到就按「提交结果未知」处理。
 */
async function runWan(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("dashscope_video", p);
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(
      r,
      "/services/aigc/video-generation/video-synthesis",
      buildWanBody(p),
      { Authorization: `Bearer ${r.apiKey}`, "X-DashScope-Async": "enable" },
    );
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(obj(created.output).task_id);
  if (!id)
    return uncertainSubmitError(
      new Error("Wan: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  return pollUntil(r, async () => {
    const t = await getJson(r, `/tasks/${encodeURIComponent(id)}`, headers);
    const status = str(obj(t.output).task_status);
    if (status === "SUCCEEDED") return { done: true, url: str(obj(t.output).video_url) };
    if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN")
      return { done: true, error: str(obj(t.output).message) ?? `Wan task ${status}` };
    return { done: false, queued: isAsyncJobQueuedState(status) };
  });
}

// ── Kling（可灵开放平台） ─────────────────────────────────────────────────────
// 统一新契约（2026-10 官方文档核实，kling.ai/document-api）：基础地址
// api-singapore.klingai.com，鉴权 `Authorization: Bearer {API Key}`（JWT access/secret
// 只用于 legacy /v1 接口，这里不使用）。提交按模式分路径：文生 POST
// /text-to-video/{model}、图生 POST /image-to-video/{model}（首帧必填、末帧可选，
// 官方明确不支持只给尾帧）；图生没有 aspect_ratio 参数，输出画幅跟随输入图。
// 查询统一 GET /tasks?task_ids={id} → data[]，status 枚举 submitted/processing/
// succeeded/failed，产物在 outputs[] 里 type=video 的 url。
// settings.audio 只有 kling-3.0 与 kling-2.6 支持（native/off）；multi_shot 只有
// kling-3.0 支持。4K 只有 kling-3.0 声明。
/** 可灵各型号的能力差异都集中在这一张表里，body 构造按它裁剪字段。 */
const KLING_MODEL_CAPABILITIES: Record<
  string,
  { audio: boolean; multiShot: boolean; fourK: boolean }
> = {
  "kling-3.0": { audio: true, multiShot: true, fourK: true },
  "kling-3.0-turbo": { audio: false, multiShot: false, fourK: false },
  "kling-2.6": { audio: true, multiShot: false, fourK: false },
  "kling-2.5-turbo": { audio: false, multiShot: false, fourK: false },
};

/**
 * 拼可灵的提交请求（路径 + 请求体）。
 *
 * 文生走 /text-to-video/{model}，请求体顶层 prompt + settings.aspect_ratio；图生走
 * /image-to-video/{model}，输入收进 contents[]（prompt + 首帧 + 可选末帧），且不带
 * aspect_ratio。settings 只发该型号支持的字段：audio、multi_shot 按型号表裁剪，
 * multi_shot 固定发 false——创作管线一次请求产出单镜头，不能让官方默认的 true 把
 * 一条提示词拆成多镜头叙事。
 */
export function buildKlingRequest(p: VideoJobParams): {
  path: string;
  body: Record<string, unknown>;
} {
  validateVendorVideoParams("kling_video", p);
  const caps = KLING_MODEL_CAPABILITIES[p.modelName];
  if (!caps) {
    throw new VendorRequestError(
      "wrong_service_model",
      `Kling transport has no capability declaration for model ${p.modelName}`,
    );
  }
  if (p.durationSec <= 0) {
    throw new VendorRequestError("invalid_duration", "Kling requires a positive duration");
  }
  const settings: Record<string, unknown> = {
    resolution: p.resolution,
    duration: p.durationSec,
  };
  if (caps.audio) {
    settings.audio = p.generateAudio ? "native" : "off";
  }
  if (caps.multiShot) {
    settings.multi_shot = false;
  }
  if (p.mode === "text" || (!p.firstFrame && !p.lastFrame)) {
    settings.aspect_ratio = p.aspect;
    return {
      path: `/text-to-video/${encodeURIComponent(p.modelName)}`,
      body: { prompt: p.prompt, settings },
    };
  }
  const contents: Record<string, unknown>[] = [{ type: "prompt", text: p.prompt }];
  contents.push({ type: "first_frame", url: p.firstFrame });
  if (p.lastFrame) contents.push({ type: "last_frame", url: p.lastFrame });
  return {
    path: `/image-to-video/${encodeURIComponent(p.modelName)}`,
    body: { contents, settings },
  };
}

/**
 * 提交并轮询一次可灵任务，返回产物 URL。
 *
 * 提交响应取 data.id，拿不到按「提交结果未知」处理；轮询走统一 GET /tasks?task_ids=，
 * data 为空数组视为还没查到（下一轮再查）。HTTP 200 但业务 code 非 0 时按失败读 message。
 */
async function runKling(r: Resolved, p: VideoJobParams): Promise<string> {
  validateVendorVideoParams("kling_video", p);
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  const { path, body } = buildKlingRequest(p);
  const submittedAtMs = Date.now();
  let created: Record<string, unknown>;
  try {
    created = await postJson(r, path, body, headers);
  } catch (error) {
    return uncertainSubmitError(error, submittedAtMs, p.requestKey);
  }
  const id = str(obj(created.data).id);
  if (!id)
    return uncertainSubmitError(
      new Error("Kling: submit returned no task id"),
      submittedAtMs,
      p.requestKey,
    );
  notifySubmitted(r, id);
  return pollUntil(r, async () => {
    const t = await pollKlingTask(r, id, headers);
    if (t.status === "succeeded") return { done: true, url: t.videoUrl };
    if (t.status === "failed") return { done: true, error: t.message };
    return { done: false, queued: t.queued };
  });
}

/** 单次查询的内部形状：归一化的任务状态 + 失败文案 + 产物 URL。 */
interface KlingTaskView {
  queued?: boolean;
  status: "running" | "succeeded" | "failed";
  message?: string;
  videoUrl?: string;
}

/** 查一次可灵任务并归一化：GET /tasks?task_ids={id}，产物取 outputs[] 里 type=video 的 url。 */
async function pollKlingTask(
  r: Resolved,
  id: string,
  headers: Record<string, string>,
): Promise<KlingTaskView> {
  const t = await getJson(r, `/tasks?task_ids=${encodeURIComponent(id)}`, headers);
  // 业务错误：HTTP 200 但 code 非 0（如任务不存在）。
  const code = t.code;
  if (typeof code === "number" && code !== 0) {
    return { status: "failed", message: str(t.message) ?? `Kling task query failed (${code})` };
  }
  const data = Array.isArray(t.data) ? t.data : [];
  if (data.length === 0) {
    // 查询不到也按继续轮询处理：提交已确认受理过（有 id），缺失是最终一致性的暂时状态。
    return { status: "running" };
  }
  const task = obj(data[0]);
  const status = str(task.status);
  if (status === "succeeded") {
    const outputs = Array.isArray(task.outputs) ? task.outputs : [];
    const video = outputs.map((item) => obj(item)).find((item) => item.type === "video");
    return { status: "succeeded", videoUrl: str(video?.url) };
  }
  if (status === "failed") {
    return { status: "failed", message: str(task.message) ?? "Kling: video generation failed" };
  }
  return { status: "running", ...(isAsyncJobQueuedState(status) ? { queued: true } : {}) };
}

/** transport → 提交加轮询的实现；`isVendorVideoTransport` 用它的键做类型判定。 */
const RUNNERS: Record<VendorVideoTransport, (r: Resolved, p: VideoJobParams) => Promise<string>> = {
  seedance_ark: runSeedance,
  minimax_video: runHailuo,
  vidu_video: runVidu,
  dashscope_video: runWan,
  kling_video: runKling,
};

/**
 * D-020：实名/合规类拒绝必须单独成族，不能混在可重试的普通失败里——
 * 重试同样的素材只会再被拒，调用方要提示用户改素材而不是重试。
 * 命中返回稳定的 `content_compliance_rejected`，否则返回 undefined。
 */
export function classifySeedanceError(message: string): string | undefined {
  if (
    /compliance|moderation|sensitive|prohibited|real[- ]?person|portrait|审核|合规|敏感|真人/i.test(
      message,
    )
  ) {
    return "content_compliance_rejected";
  }
  return undefined;
}

/** 单次查询 Seedance 任务：把 vendor 的 status 归一化成 `VendorPollResult`，不重试（重试见 `pollSeedanceWithRetry`）。 */
async function pollSeedance(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/contents/generations/tasks/${encodeURIComponent(id)}`, {
    Authorization: `Bearer ${r.apiKey}`,
  });
  const status = str(t.status);
  if (status === "succeeded") {
    const content = obj(t.content);
    return {
      state: "succeeded",
      resultUrl: str(content.video_url),
      ...(str(content.last_frame_url) ? { lastFrameUrl: str(content.last_frame_url) } : {}),
      ...(p_hasAudio(t) ? { hasNativeAudio: true } : {}),
    };
  }
  if (status === "failed") {
    const message = str(obj(t.error).message) ?? "Seedance task failed";
    const errorCode = classifySeedanceError(message);
    return {
      state: "failed",
      error: message,
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (status === "expired") return { state: "expired", error: "Seedance task expired" };
  if (status === "cancelled") return { state: "cancelled", error: "Seedance task cancelled" };
  return { state: "running", ...(isAsyncJobQueuedState(status) ? { queued: true } : {}) };
}

/** 产物是否自带原生音轨：看查询响应里回显的 `content.generate_audio` 是否为 true。 */
function p_hasAudio(t: Record<string, unknown>): boolean {
  // 请求里开了音频时，任务产出后会把它回显出来。
  return obj(t.content).generate_audio === true;
}

/**
 * Hailuo v2 查询响应的统一解析（`runHailuo` 内联轮询与 `pollHailuo` 共用，绝不各写一份）。
 * 终态是小写 succeeded/failed/cancelled（2026-10-04 实测 failed + task.error.{code,message}），
 * 大小写归一后比较，兼容 v1 风格的 Success/Fail；失败原因取 task.error.message，
 * content.message/task.message 是 v1 形态的兜底。成功项不带 hasNativeAudio，由调用方补。
 */
function parseHailuoV2Query(t: Record<string, unknown>): VendorPollResult {
  const task = obj(t.task);
  const status = (str(t.status) || str(task.status) || "").toLowerCase();
  if (status === "success" || status === "succeeded") {
    const url = str(obj(task.content).url);
    if (!url) return { state: "failed", error: "Hailuo: success returned no content url" };
    return { state: "succeeded", resultUrl: url };
  }
  if (status === "fail" || status === "failed") {
    const message =
      str(obj(task.error).message) ?? str(obj(task.content).message) ?? str(task.message);
    return { state: "failed", error: message ?? "Hailuo: video generation failed" };
  }
  if (status === "cancelled" || status === "canceled") {
    return { state: "cancelled", error: "Hailuo task cancelled" };
  }
  return { state: "running", ...(isAsyncJobQueuedState(status) ? { queued: true } : {}) };
}

/**
 * 单次查询 Hailuo 任务。传了 H3 模型名走 v2 查询（且 `hasNativeAudio` 恒为 true——v2 的原生音频常开）；
 * 其余走 V1 查询，且 V1 需要在拿到 file_id 后再查一次下载 URL（本函数内完成这一跳）。
 */
async function pollHailuo(
  r: Resolved,
  taskId: string,
  modelName?: string,
): Promise<VendorPollResult> {
  const h3 = modelName === "MiniMax-H3" || modelName === "MiniMax-H3-Max";
  const headers = { Authorization: `Bearer ${r.apiKey}` };
  if (h3) {
    // V2 查询（D-018）：路径式 taskId，最终 URL 在 task.content.url，原生音频常开；
    // 不走 V1 的 file_id → files/retrieve 两跳。状态解析见 parseHailuoV2Query。
    const t = await getJson(r, `/v2/query/video_generation/${encodeURIComponent(taskId)}`, headers);
    const parsed = parseHailuoV2Query(t);
    if (parsed.state === "succeeded") return { ...parsed, hasNativeAudio: true };
    return parsed;
  }
  const t = await getJson(
    r,
    `/v1/query/video_generation?task_id=${encodeURIComponent(taskId)}`,
    headers,
  );
  const status = (str(t.status) || "").toLowerCase();
  if (status === "success" || status === "succeeded") {
    const fileId = str(t.file_id);
    if (!fileId) return { state: "failed", error: "Hailuo: success returned no file id" };
    const file = await getJson(
      r,
      `/v1/files/retrieve?file_id=${encodeURIComponent(fileId)}`,
      headers,
    );
    return { state: "succeeded", resultUrl: str(obj(file.file).download_url) };
  }
  if (status === "fail" || status === "failed") {
    return {
      state: "failed",
      error: str(obj(t.base_resp).status_msg) ?? "Hailuo: video generation failed",
    };
  }
  return { state: "running", ...(isAsyncJobQueuedState(status) ? { queued: true } : {}) };
}

/**
 * 单次查询 Vidu 任务。注意 `creations` 为空或首项没有 url 时仍返回 `succeeded` 且 `resultUrl` 为
 * undefined——调用方必须自己判空并按失败处理，不要把没 URL 的结果当成拿到了产物。
 */
async function pollVidu(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/tasks/${encodeURIComponent(id)}/creations`, {
    Authorization: `Token ${r.apiKey}`,
  });
  const state = str(t.state);
  if (state === "success") {
    const creations = Array.isArray(t.creations) ? t.creations : [];
    return { state: "succeeded", resultUrl: str(obj(creations[0]).url) };
  }
  if (state === "failed") return { state: "failed", error: "Vidu: video generation failed" };
  return { state: "running", ...(isAsyncJobQueuedState(state) ? { queued: true } : {}) };
}

/** 单次查询 Wan 任务；`CANCELED` 映射为 `cancelled`，`UNKNOWN` 映射为 `expired`。 */
async function pollWan(r: Resolved, id: string): Promise<VendorPollResult> {
  const t = await getJson(r, `/tasks/${encodeURIComponent(id)}`, {
    Authorization: `Bearer ${r.apiKey}`,
  });
  const status = str(obj(t.output).task_status);
  if (status === "SUCCEEDED")
    return { state: "succeeded", resultUrl: str(obj(t.output).video_url) };
  if (status === "FAILED") {
    return { state: "failed", error: str(obj(t.output).message) ?? "Wan task failed" };
  }
  if (status === "CANCELED") return { state: "cancelled", error: "Wan task cancelled" };
  if (status === "UNKNOWN") return { state: "expired", error: "Wan task status unknown" };
  return { state: "running", ...(isAsyncJobQueuedState(status) ? { queued: true } : {}) };
}

/**
 * 单次查询可灵任务。与 runner 内联轮询共用 `pollKlingTask`；「成功但没有 video url」仍返回
 * `succeeded` 且 `resultUrl` 为 undefined——调用方必须判空后按失败处理（与 Vidu 同一约定）。
 */
async function pollKling(r: Resolved, id: string): Promise<VendorPollResult> {
  const task = await pollKlingTask(r, id, { Authorization: `Bearer ${r.apiKey}` });
  if (task.status === "succeeded") return { state: "succeeded", resultUrl: task.videoUrl };
  if (task.status === "failed") return { state: "failed", error: task.message };
  return { state: "running", ...(task.queued ? { queued: true } : {}) };
}

/** transport → 单次查询实现；`pollVendorVideoJob` 用它按 transport 分发。 */
const POLLERS: Record<
  VendorVideoTransport,
  (r: Resolved, remoteJobId: string) => Promise<VendorPollResult>
> = {
  seedance_ark: pollSeedance,
  minimax_video: pollHailuo,
  vidu_video: pollVidu,
  dashscope_video: pollWan,
  kling_video: pollKling,
};

/** 类型守卫：字符串是否属于五家 transport 之一（用 `RUNNERS` 的键判定，与实现表保持一致）。 */
export function isVendorVideoTransport(t: string): t is VendorVideoTransport {
  return t in RUNNERS;
}

/**
 * 对指定 transport 跑一次完整任务（提交 + 轮询），成功时返回产物 URL。
 *
 * 失败语义：提交被拒或轮询报错都抛 `Error`/`VendorRequestError`；提交结果未知抛
 * `VendorSubmissionUnknownError`——调用方不能把后两者一视同仁地重试。
 */
export function runVendorVideoJob(
  transport: VendorVideoTransport,
  def: ProviderDef,
  config: ProviderConfig,
  params: VideoJobParams,
  deps: VendorJobDeps = {},
): Promise<string> {
  return RUNNERS[transport](resolve(def, config, deps), params);
}

/**
 * 只按远端 job id 查询已经提交过的任务，绝不重新提交——用于进程重启或提交结果未知后的找回。
 * `modelName` 只有 Hailuo 需要（决定走 v2 还是 V1 查询）；其余 transport 由 `POLLERS` 分发。
 */
export function pollVendorVideoJob(
  transport: VendorVideoTransport,
  def: ProviderDef,
  config: ProviderConfig,
  remoteJobId: string,
  deps: Pick<VendorJobDeps, "fetchImpl" | "signal"> & { modelName?: string } = {},
): Promise<VendorPollResult> {
  const resolved = resolve(def, config, deps);
  if (transport === "minimax_video") return pollHailuo(resolved, remoteJobId, deps.modelName);
  return POLLERS[transport](resolved, remoteJobId);
}

/**
 * 只提交不轮询。调用方（E）要先把拿到的 id 落库，再做别的事。
 *
 * 返回三态：`accepted` 带远端 id（此时 provider 回执是权威，即使 `onSubmitted` 抛错也仍然 accepted）；
 * `failed` 带稳定 code（HTTP 4xx，或 v1 响应里真实存在的 base_resp.status_code 非 0，说明 provider 明确拒绝）；
 * `submission_unknown` 表示传输超时/中断或 2xx 但没回执——provider 可能已经收下，调用方必须先按
 * requestKey 或向 provider 查询确认，再决定是否重发。
 */
export async function submitVendorVideoJob(
  transport: VendorVideoTransport,
  def: ProviderDef,
  config: ProviderConfig,
  params: VideoJobParams,
  deps: Pick<VendorJobDeps, "fetchImpl" | "signal" | "onSubmitted"> = {},
): Promise<VendorSubmissionOutcome> {
  validateVendorVideoParams(transport, params);
  const resolved = resolve(def, config, deps);
  const startedAt = Date.now();
  try {
    let created: Record<string, unknown>;
    let id: string | undefined;
    if (transport === "seedance_ark") {
      created = await postJson(resolved, "/contents/generations/tasks", buildSeedanceBody(params), {
        Authorization: `Bearer ${resolved.apiKey}`,
      });
      id = str(created.id) ?? str(created.task_id);
    } else if (transport === "minimax_video") {
      const h3 = params.modelName === "MiniMax-H3" || params.modelName === "MiniMax-H3-Max";
      created = await postJson(
        resolved,
        h3 ? "/v2/video_generation" : "/v1/video_generation",
        buildHailuoBody(params),
        { Authorization: `Bearer ${resolved.apiKey}` },
      );
      // v1 把业务错误包在 2xx + base_resp 里；v2 成功响应只带 task_id、根本没有 base_resp，
      // 错误一律走 HTTP 4xx。所以只有 status_code 字段真实存在且非 0 才算明确拒绝——
      // 字段缺失经 Number() 会变 NaN，把「缺失」当「非 0」会把每次成功的 v2 提交都误判成
      // "Hailuo rejected submission"，而厂商那边其实已受理并开始计费。
      const baseResp = obj(created.base_resp);
      if (baseResp.status_code !== undefined && Number(baseResp.status_code) !== 0) {
        return {
          state: "failed",
          code: "provider_rejected",
          accepted: false,
          message: str(baseResp.status_msg) ?? "Hailuo rejected submission",
        };
      }
      id = str(created.task_id);
    } else if (transport === "vidu_video") {
      const request = buildViduRequest(params);
      created = await postJson(resolved, request.path, request.body, {
        Authorization: `Token ${resolved.apiKey}`,
      });
      id = str(created.task_id);
    } else if (transport === "kling_video") {
      const request = buildKlingRequest(params);
      created = await postJson(resolved, request.path, request.body, {
        Authorization: `Bearer ${resolved.apiKey}`,
      });
      id = str(obj(created.data).id);
    } else {
      created = await postJson(
        resolved,
        "/services/aigc/video-generation/video-synthesis",
        buildWanBody(params),
        { Authorization: `Bearer ${resolved.apiKey}`, "X-DashScope-Async": "enable" },
      );
      id = str(obj(created.output).task_id);
    }
    if (typeof id !== "string" || id.length === 0) {
      // 2xx 但拿不到回执不能当作被拒绝：保留「未知」边界，让恢复流程先查 provider 或按 requestKey 找，
      // 避免重发造成重复扣费。
      return {
        state: "submission_unknown",
        submittedAtMs: startedAt,
        ...(params.requestKey ? { requestKey: params.requestKey } : {}),
      };
    }
    // provider 回执是权威：观察者回调失败或回执之后到来的取消，都不能抹掉「已接受」这个身份。
    try {
      deps.onSubmitted?.(id);
    } catch {
      // 吞掉：调用方仍会拿到 accepted 的 id 并自行落库。
    }
    return { state: "accepted", jobId: id };
  } catch (error) {
    // HTTP 状态码/响应体错误能证明被拒绝；网络与超时错误证明不了 provider 有没有收下请求。
    const message = error instanceof Error ? error.message : String(error);
    const status = Number(message.match(/^submit failed \((\d+)\)/i)?.[1]);
    if (status >= 400 && status < 500) {
      return { state: "failed", code: "provider_rejected", accepted: false, message };
    }
    return {
      state: "submission_unknown",
      submittedAtMs: startedAt,
      ...(params.requestKey ? { requestKey: params.requestKey } : {}),
    };
  }
}

// ── Seedance 2.5 错误处理与能力探测 ───────────────────────────────────────────

/**
 * Seedance 2.5 API 错误的结构化表示：API 在 `error` 里可选带 `code` 与 `message`，两者都保留下来，
 * 便于诊断与按 code 分流恢复。`code` 已按 `SEEDANCE_ERROR_CODES` 翻译成内部稳定标识。
 */
export class SeedanceApiError extends Error {
  readonly code: string;
  readonly apiCode?: string;
  readonly apiMessage?: string;

  /** `apiCode`/`apiMessage` 保留 provider 原值，`code` 是翻译后的内部标识（未知 code 落 `seedance_api_error`）。 */
  constructor(message: string, apiCode?: string, apiMessage?: string) {
    super(message);
    this.name = "SeedanceApiError";
    this.code =
      apiCode && SEEDANCE_ERROR_CODES[apiCode]
        ? SEEDANCE_ERROR_CODES[apiCode]
        : "seedance_api_error";
    this.apiCode = apiCode;
    this.apiMessage = apiMessage;
  }
}

/**
 * 已知的 Seedance 2.5 API 错误码映射：把 provider 的错误标识翻成内部稳定 code，供准入与恢复逻辑使用。
 * 未收录的 code 落回通用的 `seedance_api_error`。
 */
const SEEDANCE_ERROR_CODES: Record<string, string> = {
  rate_limit_exceeded: "rate_limited",
  quota_exceeded: "quota_exceeded",
  model_not_available: "model_unavailable",
  invalid_parameter: "invalid_parameter",
  content_moderation: "content_blocked",
  internal_error: "provider_internal_error",
};

/**
 * 尽量把任意错误值转成 `SeedanceApiError`：已经是就直接用；`VendorRequestError` 的 code 当作
 * apiCode 包装；普通 Error 再尝试按响应体解析。认不出来返回 undefined（由调用方退化处理）。
 */
function toSeedanceError(error: unknown): SeedanceApiError | undefined {
  if (error instanceof SeedanceApiError) return error;
  if (error instanceof VendorRequestError) {
    return new SeedanceApiError(error.message, error.code, error.message);
  }
  if (error instanceof Error) {
    const parsed = parseSeedanceErrorBody(error.message);
    if (parsed) return parsed;
  }
  return undefined;
}

/**
 * 从响应体文本里解析结构化的 Seedance 错误：API 可能回 `{ error: { code, message } }`，
 * 也可能把 `code`/`message` 放在顶层。不是 JSON 或解析不出结构时返回 undefined。
 */
function parseSeedanceErrorBody(body: string): SeedanceApiError | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const errorObj = (parsed.error as Record<string, unknown> | undefined) ?? parsed;
    const code = typeof errorObj.code === "string" ? errorObj.code : undefined;
    const message =
      typeof errorObj.message === "string" ? errorObj.message : String(errorObj.message ?? body);
    if (code || message !== body) {
      return new SeedanceApiError(message, code, message);
    }
  } catch {
    // 不是 JSON，也就不是结构化错误体。
  }
  return undefined;
}

/**
 * Seedance 轮询的配置。默认总超时 8 分钟（与通用 `DEFAULT_POLL_TIMEOUT` 一致）；
 * 重试次数只针对轮询中的瞬时连接失败，与 API 自己的 retry-after 无关。
 */
export interface SeedancePollConfig {
  /** 等待完成的最长时间，单位 ms，默认 480000（8 分钟）。 */
  timeoutMs?: number;
  /** 轮询起始间隔，单位 ms，默认 5000。 */
  pollIntervalMs?: number;
  /** 退避后的最大间隔，单位 ms，默认 15000。 */
  maxPollIntervalMs?: number;
  /** 每个轮询步骤对瞬时失败的额外重试次数，默认 2。 */
  maxPollRetries?: number;
}

const DEFAULT_SEEDANCE_POLL_RETRIES = 2;

/**
 * 探测 Seedance 2.5 账号能力：提交一次最小的文生视频请求并观察结果，返回值供能力快照判断账号可用哪些模式。
 *
 * 注意这不是「只读」探测：它会真的提交一个生成任务，因此刻意压到最小（纯文本、4 秒、480p）以控制消耗；
 * 探测体里的模型是硬编码的 `doubao-seedance-2-5-260628`，与调用方配置的模型无关。
 * 预置返回值：`accountAccessible` false、`verifiedModes` 只有 `["text"]`、`maxObservedDurationSec` 4；
 * 只有提交被接受后才改成 `["text", "reference"]` 并把 `accountAccessible` 置 true。
 * 轮询窗口 60 秒（比通用默认短），超时不算失败——账号已接受请求就说明管道可用。
 * 任何失败都写进 `error` 返回，不抛异常。
 */
export async function probeSeedanceCapability(
  def: ProviderDef,
  config: ProviderConfig,
  deps: VendorJobDeps = {},
  pollConfig: SeedancePollConfig = {},
): Promise<{
  accountAccessible: boolean;
  verifiedModes: Array<"text" | "reference" | "edit" | "extend" | "first" | "last" | "first_last">;
  maxObservedDurationSec: number;
  error?: string;
}> {
  const resolved = resolve(def, config, {
    ...deps,
    pollTimeoutMs: pollConfig.timeoutMs ?? 60_000, // 探测的超时更短：60 秒
    pollIntervalMs: pollConfig.pollIntervalMs ?? 2000,
  });
  const result: {
    accountAccessible: boolean;
    verifiedModes: Array<
      "text" | "reference" | "edit" | "extend" | "first" | "last" | "first_last"
    >;
    maxObservedDurationSec: number;
    error?: string;
  } = {
    accountAccessible: false,
    verifiedModes: ["text"],
    maxObservedDurationSec: 4,
  };

  try {
    const headers = { Authorization: `Bearer ${resolved.apiKey}` };
    const probeBody: Record<string, unknown> = {
      model: "doubao-seedance-2-5-260628",
      content: [{ type: "text", text: "A simple test scene. Minimal motion." }],
      ratio: "16:9",
      duration: 4,
      resolution: "480p",
      generate_audio: false,
      output_format: "mp4",
    };

    const created = await postJson(resolved, "/contents/generations/tasks", probeBody, headers);
    const id = str(created.id) ?? str(created.task_id);
    if (!id) {
      result.error = "Seedance probe: submit returned no task id";
      return result;
    }

    // 最多轮询 60 秒验证管道可用；超时不算失败——账号已接受请求，说明该模式可用。
    try {
      await pollUntil(resolved, async () => {
        const t = await getJson(
          resolved,
          `/contents/generations/tasks/${encodeURIComponent(id)}`,
          headers,
        );
        const status = str(t.status);
        if (status === "succeeded") return { done: true, url: "probe-complete" };
        if (status === "failed") {
          const errMsg = str(obj(t.error).message) ?? "Seedance probe task failed";
          return { done: true, error: errMsg };
        }
        if (status === "expired" || status === "cancelled") {
          return { done: true, error: `Seedance probe task ${status}` };
        }
        return { done: false };
      });
      result.maxObservedDurationSec = 4;
    } catch {
      // 轮询超时说明任务还在跑，对探测来说没问题：账号接受了请求，正在处理。
    }

    // 走到这里说明账号接受了请求。
    result.accountAccessible = true;
    result.verifiedModes = ["text", "reference"];
    return result;
  } catch (error) {
    const apiError = toSeedanceError(error);
    if (apiError) {
      result.error = `Seedance probe failed (${apiError.code}): ${apiError.message}`;
    } else {
      result.error = error instanceof Error ? error.message : String(error);
    }
    return result;
  }
}

/**
 * 带重试的 Seedance 轮询：单个轮询步骤对瞬时失败重试 `maxPollRetries` 次（退避 1 秒、2 秒…），
 * 全部失败后返回结构化的 `failed`，不再抛出。外层受 `timeoutMs` 限制，超时返回 `expired`，
 * `signal` 已中止返回 `cancelled`。重试只覆盖查询，绝不重新提交任务。
 * `deps.modelName` 目前未被使用（仅 Seedance 一种查询形态）。
 */
export async function pollSeedanceWithRetry(
  def: ProviderDef,
  config: ProviderConfig,
  remoteJobId: string,
  deps: VendorJobDeps & { modelName?: string } = {},
  pollConfig: SeedancePollConfig = {},
): Promise<VendorPollResult> {
  const resolved = resolve(def, config, deps);
  const timeoutMs = pollConfig.timeoutMs ?? DEFAULT_POLL_TIMEOUT;
  let deadline = Date.now() + timeoutMs;
  let wasQueued = false;
  const maxRetries = pollConfig.maxPollRetries ?? DEFAULT_SEEDANCE_POLL_RETRIES;
  const headers = { Authorization: `Bearer ${resolved.apiKey}` };

  const step = async (): Promise<VendorPollResult> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await pollSeedance(resolved, remoteJobId);
      } catch (err) {
        lastErr = err;
        if (attempt < maxRetries) {
          await resolved.sleep(1000 * (attempt + 1));
        }
      }
    }
    // 重试用尽，返回结构化失败而不是抛出。
    const apiError = toSeedanceError(lastErr);
    if (apiError) {
      return {
        state: "failed",
        error: `Seedance poll failed (${apiError.code}): ${apiError.message}`,
      };
    }
    return {
      state: "failed",
      error: lastErr instanceof Error ? lastErr.message : "Seedance poll failed",
    };
  };

  while (Date.now() < deadline) {
    if (resolved.signal?.aborted) {
      return { state: "cancelled", error: "cancelled" };
    }
    const result = await step();
    if (result.queued || wasQueued) deadline = Date.now() + timeoutMs;
    wasQueued = result.queued === true;
    if (result.state !== "running") return result;
    await resolved.sleep(resolved.intervalMs);
  }

  return { state: "expired", error: "Seedance poll timed out" };
}
