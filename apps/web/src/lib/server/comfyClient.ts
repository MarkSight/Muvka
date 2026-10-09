/**
 * ComfyUI 传输层（Node 侧）：驱动一份已登记的 API 格式 workflow 在 ComfyUI 服务上跑完一次生成。
 *
 * 数据通道：调用方给的 baseUrl + workflow JSON + `GenerationIntent` → 探测注入点 → 上传参考图
 * → `/prompt` 提交 → 轮询 `/history/<promptId>` → 返回 `/view` 结果 URL。
 * 边界：只处理 HTTP 与文件；节点映射、帧数换算、像素计算都在 `packages/providers` 的
 *   `analyzeComfyWorkflow` / `applyWorkflowInputs` 里，本模块不重新推导。凭证不由本模块解析，
 *   baseUrl 由调用方从 provider 配置行取出（个人连接优先，回退系统连接）。
 * 请求参数：像素尺寸总是按项目画幅覆盖 workflow 自带值，时长并入帧数换算；负向提示只有探测到
 *   `negativePromptPath` 时才写进图，H3 的 `weight_dtype` 只在 H3 任务上注入。
 * 超时语义：单请求 30s 上限（`MARKARTLAND_COMFY_REQUEST_TIMEOUT_MS`），轮询总预算 20 分钟
 *   （`MARKARTLAND_COMFY_POLL_TIMEOUT_MS`）。轮询超时只表示本地等不到结果，远端任务可能仍在跑，
 *   不代表生成失败——恢复路径见 `pollComfyJobResult`。
 * 连接失败的用户可见后果：抛出 `ComfyConnectionError`，其中文消息直接成为任务失败原因，
 *   而不是底层 fetch 的报错文本。
 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { materializeForProvider } from "@markartland/db";
import {
  type ComfyGraph,
  type ComfyOutputRef,
  type ComfyWorkflowMapping,
  type H3WeightDType,
  applyWorkflowInputs,
  comfyViewUrl,
  extractComfyOutput,
  inputContractFromComfy,
  probeComfyWorkflow,
  project,
} from "@markartland/providers";
import { type GenerationIntent, calculateVideoDimensions } from "@markartland/shared";
import { MAX_REFERENCE_MEDIA_BYTES } from "@markartland/shared";
import { resolveTrustedLocalFile } from "./localRefPolicy";
import { fetchWithOutboundPolicy } from "./outboundPolicy";
import { readResponseBytes } from "./resourceBudget";
import { runWithLocalEndpointLease } from "./schedulerPolicy";

const POLL_INTERVAL_FAST_MS = 1500;
const POLL_INTERVAL_SLOW_MS = 3000;
const POLL_FAST_ROUNDS = 10;
// 远端 H3 over Tailscale：光冷启动就要约 5 分钟才进生成，所以默认预算 20 分钟（部署指引要求
// 至少 15 分钟）；可用环境变量覆盖。
const POLL_TIMEOUT_MS = Number(process.env.MARKARTLAND_COMFY_POLL_TIMEOUT_MS ?? 20 * 60_000);
/** 单请求上限：提交/上传/轮询超过这个时间没响应，就当作连接卡死并中止——这样死掉的
 * keep-alive socket 不会把并发度为 1 的 ComfyUI 池永久占住。 */
const REQUEST_TIMEOUT_MS = Number(process.env.MARKARTLAND_COMFY_REQUEST_TIMEOUT_MS ?? 30_000);
const H3_PIXEL_LIMIT_ENV = "MARKARTLAND_H3_MAX_PIXELS";
const H3_WEIGHT_DTYPE_ENV = "MARKARTLAND_H3_WEIGHT_DTYPE";
const H3_WEIGHT_DTYPES: ReadonlySet<H3WeightDType> = new Set([
  "default",
  "fp8_e4m3fn",
  "fp8_e4m3fn_fast",
  "fp8_e5m2",
]);

/**
 * 让已被模型占掉大部分显存的服务器选一个更小的 H3 latent，同时不抬高 workflow 自己声明的
 * 训练面积上限。缺省仍是探测到的 workflow 上限；部署可以通过 `MARKARTLAND_H3_MAX_PIXELS` 选更低的。
 */
export function h3PixelCeiling(
  task: "fl2va" | "ref2va" | undefined,
  detectedMaxPixels: number | undefined,
  configuredValue = process.env[H3_PIXEL_LIMIT_ENV],
): number | undefined {
  if (!task || detectedMaxPixels === undefined) return detectedMaxPixels;
  const configured = Number(configuredValue);
  if (!Number.isFinite(configured) || configured <= 0) return detectedMaxPixels;
  return Math.min(detectedMaxPixels, Math.floor(configured));
}

/** 只接受 ComfyUI 已知的 H3 loader dtype；部署值非法时沿用 workflow 默认。 */
export function h3WeightDType(
  configuredValue = process.env[H3_WEIGHT_DTYPE_ENV],
): H3WeightDType | undefined {
  if (!configuredValue || !H3_WEIGHT_DTYPES.has(configuredValue as H3WeightDType)) {
    return undefined;
  }
  return configuredValue as H3WeightDType;
}
/** 瞬时连接失败（过期 keep-alive socket、网络抖一下）先重试再判失败，避免一个丢包就把
 * 正常服务器报成「离线」。 */
const MAX_CONNECT_RETRIES = 2;

/** 去掉 baseUrl 末尾的斜杠，拼端点路径时不会出现双斜杠。 */
function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/$/, "");
}

/** 协作取消检查点：已取消就抛 `cancelled`，让调度器按取消而不是失败处理。 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("cancelled");
}

/**
 * 连不上 ComfyUI 时的连接级错误。自带一句可操作的中文说明，直接作为任务失败原因展示
 * ——不会把 undici 那句难懂的 "fetch failed" 抛给用户。`cause` 留着原始错误供日志排查。
 */
export class ComfyConnectionError extends Error {
  readonly code = "comfy_connection_error";

  /** 固定中文文案里带上 baseUrl，方便用户判断是哪个 ComfyUI；`cause` 保留原始错误。 */
  constructor(baseUrl: string, cause: unknown) {
    super(
      `无法连接到生成服务（ComfyUI ${baseUrl}）：请检查服务是否在线、网络/Tailscale 连接是否正常，然后重试。`,
    );
    this.name = "ComfyConnectionError";
    (this as { cause?: unknown }).cause = cause;
  }
}

/** undici 把连接级失败统一报成 TypeError("fetch failed")，真正的原因在 `.cause.code`。
 * 这类错误是瞬时的、值得重试，与 HTTP 错误（由调用方看 res.ok 处理）不同。 */
function isTransientConnectionError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = String((err as { cause?: { code?: string } }).cause?.code ?? "").toLowerCase();
  const msg = `${err.message} ${code}`.toLowerCase();
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    msg.includes("other side closed") ||
    msg.includes("terminated") ||
    msg.includes("und_err")
  );
}

/**
 * 带单请求超时、协作取消与瞬时失败重试的 ComfyUI 请求。三条保证：请求要么有响应、要么快速
 * 失败、要么超时，绝不把池挂死；对活着的服务器只丢一个包会重试而不是直接失败；真正的连接
 * 失败抛可读的 {@link ComfyConnectionError}。
 */
async function comfyFetch(
  baseUrl: string,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_CONNECT_RETRIES; attempt++) {
    throwIfAborted(signal);
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetchWithOutboundPolicy(url, {
        purpose: "provider",
        init,
        signal: ctrl.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      // 用户/调度器的主动取消不算连接失败。
      if (signal?.aborted) throw new Error("cancelled");
      lastErr = err;
      // 自家超时触发（AbortError 但任务 signal 未中止）或瞬时 socket 错误——小退避后重试，
      // 否则抛出可读错误。
      const retryable =
        isTransientConnectionError(err) || (err instanceof Error && err.name === "AbortError");
      if (retryable && attempt < MAX_CONNECT_RETRIES) {
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
        continue;
      }
      throw new ComfyConnectionError(baseUrl, err);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  throw new ComfyConnectionError(baseUrl, lastErr);
}

/**
 * 一个任务跑完就释放 H3 加载的权重。H3 在调用方是串行的，但它占的模型内存会一直驻留到下一次
 * sampler 分配失败，所以主动释放。清理是尽力而为：失败绝不能盖住生成结果或原始错误。
 */
async function releaseH3Memory(baseUrl: string): Promise<void> {
  try {
    const res = await comfyFetch(
      baseUrl,
      `${trimBase(baseUrl)}/free`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      },
      undefined,
    );
    if (!res.ok) console.warn(`[comfy] H3 memory cleanup returned HTTP ${res.status}`);
  } catch (error) {
    console.warn("[comfy] H3 memory cleanup failed", error);
  }
}

/**
 * 取参考素材的字节：http(s) 走受策略约束的下载，其余当成受信本地路径读文件。
 *
 * 远端下载必须限时——下载卡住会把 worker 堵在到达 ComfyUI 之前，任务显示为「运行中」
 * 而远端根本没收到请求。下载总量受 `MAX_REFERENCE_MEDIA_BYTES` 约束。
 */
async function loadBytes(pathOrUrl: string): Promise<{ bytes: ArrayBuffer; name: string }> {
  if (/^https?:\/\//i.test(pathOrUrl)) {
    // 网络参考图必须有时间上限——下载卡住会把 worker 堵在到达 ComfyUI 之前
    // （任务显示「运行中」，远端却始终没收到请求）。
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetchWithOutboundPolicy(pathOrUrl, {
        purpose: "remote_media",
        signal: ctrl.signal,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (err) {
      throw new Error(
        `参考图下载失败或超时（${pathOrUrl}）：请检查该资源是否可访问。${err instanceof Error ? err.message : ""}`,
      );
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`Could not fetch reference image (${res.status})`);
    const name = basename(new URL(pathOrUrl).pathname) || "ref.png";
    const bytes = await readResponseBytes(res, MAX_REFERENCE_MEDIA_BYTES, "reference_media");
    return {
      bytes: Uint8Array.from(bytes).buffer,
      name,
    };
  }
  const fullPath = resolveTrustedLocalFile(pathOrUrl);
  const buf = await readFile(fullPath);
  const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  return { bytes, name: basename(fullPath) };
}

/** 上传一张图到 ComfyUI 的 input 库，返回 LoadImage 认的文件名（带子目录前缀时拼上）。 */
async function uploadImage(
  baseUrl: string,
  pathOrUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const { bytes, name } = await loadBytes(pathOrUrl);
  throwIfAborted(signal);
  const form = new FormData();
  form.append("image", new Blob([bytes]), name);
  form.append("overwrite", "true");
  // 任务的取消 signal 刻意不接到 multipart 上传上（中途 abort 会把请求体弄坏——回归 1c1ec45
  // 记录过）；任务取消由上下两处 throwIfAborted 检查点负责。这里只通过 comfyFetch 传
  // 纯超时信号，保证上传卡死也不会把 worker 堵在 `/prompt` 之前。
  const res = await comfyFetch(
    baseUrl,
    `${trimBase(baseUrl)}/upload/image`,
    { method: "POST", body: form },
    undefined,
  );
  throwIfAborted(signal);
  if (!res.ok) throw new Error(`ComfyUI image upload failed (${res.status})`);
  const data = (await res.json()) as { name?: string; subfolder?: string };
  throwIfAborted(signal);
  if (!data.name) throw new Error("ComfyUI upload returned no name");
  return data.subfolder ? `${data.subfolder}/${data.name}` : data.name;
}

/** 把一份 workflow 图提交到 `/prompt`，返回 `prompt_id`；节点报错和缺 id 都按失败抛出。 */
async function queuePrompt(
  baseUrl: string,
  graph: ComfyGraph,
  clientId: string,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  const res = await comfyFetch(
    baseUrl,
    `${trimBase(baseUrl)}/prompt`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: graph, client_id: clientId }),
    },
    signal,
  );
  if (!res.ok)
    throw new Error(`ComfyUI rejected the workflow (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as { prompt_id?: string; node_errors?: Record<string, unknown> };
  if (data.node_errors && Object.keys(data.node_errors).length > 0) {
    throw new Error(
      `ComfyUI reported node errors: ${JSON.stringify(data.node_errors).slice(0, 300)}`,
    );
  }
  if (!data.prompt_id) throw new Error("ComfyUI did not return a prompt id");
  return data.prompt_id;
}

type ComfyHistoryEntry = {
  status?: {
    status_str?: string;
    messages?: unknown[];
  };
};

/**
 * 从 history 条目里抽出一句可读的失败原因：取最后一条 `execution_error`，带上节点类型与 id、
 * 截断后的异常消息。history 里没有结构化错误信息时退化成通用文案。
 */
export function comfyExecutionFailure(entry: ComfyHistoryEntry): string {
  const executionError = [...(entry.status?.messages ?? [])]
    .reverse()
    .find(
      (message): message is [string, Record<string, unknown>] =>
        Array.isArray(message) &&
        message[0] === "execution_error" &&
        typeof message[1] === "object",
    )?.[1];
  const nodeType =
    typeof executionError?.node_type === "string" ? executionError.node_type : undefined;
  const nodeId = typeof executionError?.node_id === "string" ? executionError.node_id : undefined;
  const exceptionMessage =
    typeof executionError?.exception_message === "string"
      ? executionError.exception_message.trim()
      : undefined;
  const node = nodeType ? ` at ${nodeType}${nodeId ? ` (${nodeId})` : ""}` : "";
  return `ComfyUI generation failed${node}${exceptionMessage ? `: ${exceptionMessage}` : ""}`;
}

/**
 * 轮询 `/history` 直到出结果或预算耗尽。
 *
 * 前 10 轮 1.5s 一次、之后 3s 一次，兼顾短任务的响应和长任务的压力。生成中途的瞬时连接问题
 * 只是跳过这一轮（`comfyFetch` 自己已重试过），不让一次抖动把还在跑的任务判失败；真取消才抛出。
 * 到点仍无结果抛超时错误——这只说明本地等不到了，远端任务可能还在跑，调用方据此走恢复流程。
 */
async function pollHistory(
  baseUrl: string,
  promptId: string,
  outputNodeId?: string,
  signal?: AbortSignal,
): Promise<ComfyOutputRef> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let round = 0;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const interval = round < POLL_FAST_ROUNDS ? POLL_INTERVAL_FAST_MS : POLL_INTERVAL_SLOW_MS;
    await new Promise((r) => setTimeout(r, interval));
    round += 1;
    // 任务还在生成时遇到瞬时连接抖动不得判失败——继续轮询到截止时间。comfyFetch 已在
    // 单次轮询内重试过，最终仍失败就跳过这一轮。
    let res: Response;
    try {
      res = await comfyFetch(
        baseUrl,
        `${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`,
        {},
        signal,
      );
    } catch (err) {
      if (signal?.aborted) throw err; // 真取消
      continue; // 生成中途的瞬时连接错误 → 下一轮再试
    }
    if (!res.ok) continue;
    const history = (await res.json()) as Record<string, unknown>;
    const entry = history[promptId] as ComfyHistoryEntry | undefined;
    if (!entry) continue;
    if (entry.status?.status_str === "error") throw new Error(comfyExecutionFailure(entry));
    const ref = extractComfyOutput(history, promptId, outputNodeId);
    if (ref) return ref;
  }
  throw new Error(
    "ComfyUI 生成超时：长时间未返回结果，已释放生成槽位，请重试或检查 ComfyUI 任务队列。",
  );
}

/**
 * 跑一次 ComfyUI 生成。先把意图投影到 workflow 探测到的能力上（参考图数量按 LoadImage 位数量收窄），
 * 再执行；整个过程占一条 `comfyui` 本地端点租约，同一端点同时只有一次执行。
 * 租约等待预算走缺省值（15 分钟，见 schedulerPolicy 的默认超时说明）。
 *
 * 返回结果文件的可访问 URL。`onSubmitted` 在拿到 `prompt_id` 后立刻回调一次，
 * 供调用方把远端任务 id 记进 attempt 以便恢复。
 */
export async function runComfyJob(
  baseUrl: string,
  workflowJson: string,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onSubmitted?: (promptId: string) => void,
): Promise<string> {
  return runWithLocalEndpointLease("comfyui", () =>
    runComfyJobInternal(baseUrl, workflowJson, intent, signal, onSubmitted),
  );
}

/**
 * 一份 ComfyUI 工作流需要几张参考图：LoadImage 位数量加必填的具名链槽。与投影门
 * （{@link runComfyJobInternal} 的可行性判定）同一口径，供无 pin 时的选档共用，防止两处公式漂移。
 */
export function comfyRequiredReferenceImages(mapping: ComfyWorkflowMapping): number {
  return (
    mapping.imagePaths.length + (mapping.linkSlots ?? []).filter((slot) => slot.required).length
  );
}

/**
 * 一次生成能提供几张可填进图片位的参考图：身份参考加首尾帧。无具名帧槽的工作流会把首尾帧
 * 折叠成身份参考，数量不变；有具名帧槽时不折叠，这几个角色都是可填位的素材。供选档在派发前
 * 比较容量，避免把 0 参考的意图派给 N 参考工作流后撞上确定性的投影失败。
 */
export function comfyProvidedReferenceImages(intent: GenerationIntent): number {
  return intent.material.filter(
    (item) =>
      item.role === "identity_ref" || item.role === "first_frame" || item.role === "last_frame",
  ).length;
}

/**
 * {@link runComfyJob} 的实际执行体，调用前提是已持有端点租约。
 *
 * 不可行的投影会带缺口信息抛错：缺 `identity_ref` 时给「还差几张参考图」的可操作提示，其余缺口列出名字。
 * H3 任务跑完会在 finally 里释放显存，成功与失败都释放。
 */
async function runComfyJobInternal(
  baseUrl: string,
  workflowJson: string,
  intent: GenerationIntent,
  signal?: AbortSignal,
  onSubmitted?: (promptId: string) => void,
): Promise<string> {
  if (!baseUrl) throw new Error("ComfyUI base URL is not configured");
  let graph: ComfyGraph;
  try {
    graph = JSON.parse(workflowJson) as ComfyGraph;
  } catch {
    throw new Error("Stored ComfyUI workflow is not valid JSON");
  }
  const probe = probeComfyWorkflow(graph);
  if (probe.errors.includes("output_node_missing")) {
    throw new Error("ComfyUI workflow has no connected output save node");
  }
  if (probe.errors.includes("prompt_input_missing")) {
    throw new Error("ComfyUI workflow has no detected prompt input");
  }
  const mapping = probe.mapping;
  // 明确命名了关键帧输入的 workflow 保留首/尾帧角色；只暴露 N 个通用 loader 的图，把首尾帧
  // 并进身份参考。MiniMax H3 给关键帧边起了名字，所以走前一个分支。
  const hasFrameSlots =
    Boolean(mapping.imageSlots) ||
    (mapping.linkSlots ?? []).some(
      (slot) => slot.role === "first_frame" || slot.role === "last_frame",
    );
  const projectedIntent = hasFrameSlots
    ? intent
    : {
        ...intent,
        material: intent.material.map((item) =>
          item.role === "first_frame" || item.role === "last_frame"
            ? { ...item, role: "identity_ref" as const }
            : item,
        ),
      };
  const projection = project(projectedIntent, inputContractFromComfy(mapping));
  if (!projection.feasible) {
    const needed = comfyRequiredReferenceImages(mapping);
    const provided = intent.material.filter((m) => m.role === "identity_ref").length;
    if (needed > 0 && projection.gaps.includes("identity_ref")) {
      const plural = needed === 1 ? "" : "s";
      throw new Error(
        `This workflow needs ${needed} reference image${plural}, but ${provided} ${
          provided === 1 ? "was" : "were"
        } provided. Attach the missing reference image${plural}.`,
      );
    }
    throw new Error(`This workflow still needs ${projection.gaps.join(", ")}.`);
  }

  // ── MiniMax H3 边输入 ────────────────────────────────────────────────────
  // H3 把参考图/片段/音轨当作图的边，所以每个上传文件接到一个具名槽位，而不是填一个列表。
  const h3Slots = mapping.linkSlots ?? [];
  const fieldsFor = (predicate: (role: string, kind: string) => boolean): string[] =>
    h3Slots.filter((slot) => predicate(slot.role, slot.kind)).map((slot) => slot.field);
  const refImageFields = fieldsFor((role, kind) => role === "identity_ref" && kind === "image");
  const motionFields = fieldsFor((role) => role === "motion_video");
  const h3AudioFields = fieldsFor((_role, kind) => kind === "audio");
  const frameFields = fieldsFor((role) => role === "first_frame" || role === "last_frame");

  const linkValues: Record<string, string[]> = {};
  /** 把 `values` 的第 i 项上传后填进 `fields` 的第 i 个槽位，任一侧越界就跳过。 */
  const fillLinkSlots = async (fields: string[], values: string[]): Promise<void> => {
    for (let i = 0; i < fields.length; i += 1) {
      const field = fields[i];
      const path = values[i];
      if (!field || !path) continue;
      linkValues[field] = [await uploadImage(baseUrl, path, signal)];
      throwIfAborted(signal);
    }
  };

  if (h3Slots.length > 0) {
    // 身份参考在前、风格参考在后，共用同一批 ref_image_N 槽位，上限是模型实际接受的张数。
    const images = (projection.payload.images as string[] | undefined) ?? [];
    const styleImages = (projection.payload.style_images as string[] | undefined) ?? [];
    await fillLinkSlots(refImageFields, [...images, ...styleImages]);
    await fillLinkSlots(
      motionFields,
      (projection.payload.motion_videos as string[] | undefined) ?? [],
    );
    await fillLinkSlots(h3AudioFields, (projection.payload.audio as string[] | undefined) ?? []);
    for (const field of frameFields) {
      const value = projection.payload[field];
      if (typeof value === "string" && value) await fillLinkSlots([field], [value]);
    }
  }

  const localImages = mapping.imageSlots
    ? mapping.imageSlots
        .map((slot) => projection.payload[slot.field])
        .filter((value): value is string => typeof value === "string" && value.length > 0)
    : refImageFields.length > 0 && mapping.imagePaths.length === 0
      ? []
      : ((projection.payload.images as string[] | undefined) ?? []);
  const imageNames: string[] = [];
  for (const path of localImages) {
    imageNames.push(await uploadImage(baseUrl, path, signal));
    throwIfAborted(signal);
  }

  // 音频驱动的 lipsync 片段：workflow 声明了 LoadAudio 输入且请求确实带了音频时才用。
  // ComfyUI 的所有上传都进 input/ 目录，所以图片上传通道也能传音频。H3 图上 `audio` 已经表示
  // omni 参考音轨，这里用的是改过名的经典槽位，避免撞车。
  const localAudio =
    h3AudioFields.length > 0
      ? []
      : ((projection.payload.audio as string[] | undefined) ??
        (projection.payload.driving_audio as string[] | undefined) ??
        []);
  const audioNames: string[] = [];
  for (const path of localAudio) {
    audioNames.push(await uploadImage(baseUrl, path, signal));
    throwIfAborted(signal);
  }

  // 用项目画幅与分辨率替换示例 workflow 里的占位像素尺寸，让输出和项目其他素材一致。
  const { width, height } = calculateVideoDimensions(intent.aspect, intent.resolution);

  const submitMapping =
    mapping.h3Task === undefined
      ? mapping
      : { ...mapping, maxPixels: h3PixelCeiling(mapping.h3Task, mapping.maxPixels) };
  const submitGraph = applyWorkflowInputs(graph, submitMapping, {
    prompt: String(projection.payload.prompt ?? ""),
    negativePrompt: String(projection.payload.negative ?? ""),
    h3WeightDType: mapping.h3Task ? h3WeightDType() : undefined,
    imageNames,
    audioNames,
    ...(Object.keys(linkValues).length > 0 ? { linkValues } : {}),
    width,
    height,
    durationSec:
      typeof projection.payload.duration === "number"
        ? projection.payload.duration
        : (intent.durationSec ?? undefined),
    // D-005：intent 里冻结的 seed（旧的直接调用则新生成一个）写进每个 sampler 输入——
    // 用户指定的 seed 会精确执行，同一请求重放可复现。
    seed: intent.seed ?? Math.floor(Math.random() * 2_147_483_647),
    frameRatePolicy: intent.frameRatePolicy ?? undefined,
  });

  const clientId = crypto.randomUUID();
  const promptId = await queuePrompt(baseUrl, submitGraph, clientId, signal);
  onSubmitted?.(promptId);
  try {
    const ref = await pollHistory(baseUrl, promptId, mapping.outputNodeId, signal);
    return comfyViewUrl(baseUrl, ref);
  } finally {
    if (mapping.h3Task) await releaseH3Memory(baseUrl);
  }
}

/**
 * 查一次已经提交出去的远端 ComfyUI 任务，供超时后的恢复使用。
 *
 * 返回 `running` 的三种情况：历史里还没有该 id、还没有可用输出、请求瞬时失败——都不代表失败，
 * 调用方应过一会儿再查。只有 history 明确记了 `error` 才返回 `failed`。整个查询占一条
 * `comfyui` 端点租约。
 */
export async function pollComfyJobResult(
  baseUrl: string,
  workflowJson: string,
  promptId: string,
  signal?: AbortSignal,
): Promise<{ state: "running" | "succeeded" | "failed"; resultUrl?: string; error?: string }> {
  return runWithLocalEndpointLease("comfyui", () =>
    pollComfyJobResultInternal(baseUrl, workflowJson, promptId, signal),
  );
}

/** {@link pollComfyJobResult} 的执行体，调用前提是已持有端点租约。 */
async function pollComfyJobResultInternal(
  baseUrl: string,
  workflowJson: string,
  promptId: string,
  signal?: AbortSignal,
): Promise<{ state: "running" | "succeeded" | "failed"; resultUrl?: string; error?: string }> {
  if (!baseUrl) throw new Error("ComfyUI base URL is not configured");
  let graph: ComfyGraph;
  try {
    graph = JSON.parse(workflowJson) as ComfyGraph;
  } catch {
    throw new Error("Stored ComfyUI workflow is not valid JSON");
  }
  const mapping = probeComfyWorkflow(graph).mapping;
  throwIfAborted(signal);
  let res: Response;
  try {
    res = await comfyFetch(
      baseUrl,
      `${trimBase(baseUrl)}/history/${encodeURIComponent(promptId)}`,
      {},
      signal,
    );
  } catch (err) {
    if (signal?.aborted) throw err;
    return { state: "running" }; // 瞬时连接错误 → 视为仍在跑，稍后再查
  }
  if (!res.ok) return { state: "running" };
  const history = (await res.json()) as Record<string, unknown>;
  const entry = history[promptId] as ComfyHistoryEntry | undefined;
  if (!entry) return { state: "running" };
  if (entry.status?.status_str === "error") {
    return { state: "failed", error: comfyExecutionFailure(entry) };
  }
  const ref = extractComfyOutput(history, promptId, mapping.outputNodeId);
  if (!ref) return { state: "running" };
  return { state: "succeeded", resultUrl: comfyViewUrl(baseUrl, ref) };
}
