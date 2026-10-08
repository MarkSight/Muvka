/**
 * 查询 provider 的模型清单：能连上 OpenAI 兼容的 `/models` 就取远端列表，否则退回 provider
 * 自己声明的静态模型。
 *
 * 数据通道：provider `/models` 或 `ProviderDef.models` → 本模块 → `modelDiscoveryCache`
 * （`apps/web`，带 15 分钟缓存）→ 模型选择界面。
 * 降级规则：只有「不是 OpenAI 兼容传输」「配不出 baseUrl」和 HTTP 404/405（该端点不提供发现能力）
 * 才退回静态列表；鉴权失败、超时、5xx、响应不是合法 JSON 或没有 `data` 数组一律抛
 * `ModelDiscoveryError`，不得伪装成一次成功列举（D-004）。
 * 边界：只发一次 GET，不重试、不写缓存；缓存与 HTTP 错误码映射由 `modelDiscoveryCache` 负责。
 * 契约由 `__tests__/modelDiscovery.test.ts` 锁定。
 */
import type { ModelKind, ProviderConfig, ProviderDef } from "@markartland/shared";
import { joinProviderUrl, providerBaseUrl } from "./baseUrl.js";

/**
 * 一条可用于界面选择的模型条目。
 * `name` 是展示名、`modelName` 是上线用的 wire id：静态条目两者可能不同，远端发现两者都取远端 id。
 */
export interface DiscoveredProviderModel {
  kind: ModelKind;
  /** 展示名；静态声明取 `ModelDef.name`。 */
  name: string;
  /** 上线请求里的模型 id；静态声明取 `ModelDef.modelName`。 */
  modelName: string;
  /** `remote` = 来自 `/models`，`static` = 来自 `ProviderDef.models`。 */
  source: "remote" | "static";
  /** 仅文本模型会带：镜像静态声明的 `supportsVision`。 */
  supportsVision?: boolean;
  /**
   * 网关在 `/models` 条目里自带的状态串（如 `unreachable`），原样透传给界面标注；网关没给或不是
   * 非空字符串时不带该字段。静态条目永远没有。
   */
  status?: string;
}

/** 单次远端发现的条数上限，防止超大列表撑爆缓存与界面。 */
export const MAX_DISCOVERED_MODELS = 2000;
/** 单个模型 id 的长度上限（字符），超长的直接丢弃。 */
export const MAX_DISCOVERED_MODEL_ID_LENGTH = 256;

/** 发现失败的稳定错误码：不可达、鉴权失败、响应畸形、过滤后为空。 */
export type ModelDiscoveryFailureCode =
  | "discovery_unreachable"
  | "discovery_auth_failed"
  | "discovery_malformed_response"
  | "discovery_empty_response";

/**
 * 发现流程的显式失败，交给调用方展示，而不是静默退回静态能力。
 * 只有 HTTP 404/405（该端点不提供发现）才退回 provider 声明的静态模型；鉴权错误、超时与畸形
 * 响应绝不伪装成一次成功列举（D-004）。
 */
export class ModelDiscoveryError extends Error {
  /** 失败码用于 HTTP 映射；`detail` 是原始原因（HTTP 状态、解析错误信息等），可为空串。 */
  constructor(
    readonly code: ModelDiscoveryFailureCode,
    readonly detail: string = "",
  ) {
    super(code);
  }
}

/** OpenAI 兼容 `/models` 响应里关心的部分。 */
interface ModelListResponse {
  data?: unknown;
}

/**
 * 列出某个 provider 在指定模型类别下的可选项。
 *
 * 只有 OpenAI 兼容传输且配得出 baseUrl 才会请求 `${baseUrl}/models`，带 provider 声明的鉴权头，
 * 15 秒超时（超时按不可达报错）。
 * 过滤规则：丢掉空 id、超过 256 字符的 id、本次 kind 之外的跨模态已声明模型与重复 id，最多取
 * 2000 条。过滤后一条不剩算 `discovery_empty_response`，不返回空列表。
 * 失败一律抛 `ModelDiscoveryError`；404/405 与非 OpenAI 兼容传输返回静态列表。
 * `fetchFn` 让调用方注入受策略约束的 `fetch`（路由传 `providerPolicyFetch`），缺省走全局 `fetch`。
 */
export async function discoverProviderModels(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  kind: ModelKind,
  fetchFn: typeof fetch = fetch,
): Promise<DiscoveredProviderModel[]> {
  if (def.transport !== "openai_compatible") {
    return staticModels(def, kind);
  }

  const baseUrl = providerBaseUrl(def, config);
  if (!baseUrl) return staticModels(def, kind);

  let response: Response;
  try {
    response = await fetchFn(joinProviderUrl(baseUrl, "/models"), {
      headers: providerAuthHeaders(def, config),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new ModelDiscoveryError(
      "discovery_unreachable",
      error instanceof Error ? error.message : "unreachable",
    );
  }
  if (response.status === 404 || response.status === 405) return staticModels(def, kind);
  if (!response.ok) {
    throw new ModelDiscoveryError(
      response.status === 401 || response.status === 403
        ? "discovery_auth_failed"
        : "discovery_unreachable",
      `HTTP ${response.status}`,
    );
  }

  let body: ModelListResponse;
  try {
    body = (await response.json()) as ModelListResponse;
  } catch {
    throw new ModelDiscoveryError("discovery_malformed_response", "invalid JSON");
  }
  if (!body || typeof body !== "object" || !Array.isArray(body.data)) {
    throw new ModelDiscoveryError("discovery_malformed_response", "missing data array");
  }

  // provider 已声明为其它 kind 的跨模态模型不得漏进本次 kind 的清单
  // （例如同一个模型只有视频声明而无文本声明，文本清单里不能出现视频 id）。
  // 若模型在当前 kind 下也已声明，则属于多模态模型，保留在本次清单中。
  const declaredThisKind = new Set(
    def.models.filter((model) => model.kind === kind).map((model) => model.modelName),
  );
  const crossModal = new Set(
    def.models
      .filter((model) => model.kind !== kind && !declaredThisKind.has(model.modelName))
      .map((model) => model.modelName),
  );
  const seen = new Set<string>();
  const remote: DiscoveredProviderModel[] = [];
  for (const entry of body.data) {
    const id =
      entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
        ? (entry as { id: string }).id.trim()
        : "";
    if (!id || id.length > MAX_DISCOVERED_MODEL_ID_LENGTH) continue;
    const rawStatus = (entry as { status?: unknown }).status;
    const status = typeof rawStatus === "string" ? rawStatus.trim() : "";
    if (crossModal.has(id) || seen.has(id)) continue;
    seen.add(id);
    remote.push({
      kind,
      name: id,
      modelName: id,
      source: "remote",
      ...(status ? { status } : {}),
    });
    if (remote.length >= MAX_DISCOVERED_MODELS) break;
  }

  if (remote.length === 0) {
    throw new ModelDiscoveryError("discovery_empty_response", "no usable model ids");
  }
  return remote;
}

/**
 * 组装发现请求的鉴权头：没配 apiKey 就返回空对象；头名与前缀取 provider 声明，
 * 缺省 `Authorization` + `Bearer `。
 *
 * 导出供 `modelMetadata` 复用：元数据查询打的是同一个 `/models`，必须用同一套鉴权，
 * 否则会出现「发现能用、拉元数据 401」这种自相矛盾的结果。
 */
export function providerAuthHeaders(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
): Record<string, string> {
  const apiKey = config?.inputValues.apiKey?.trim();
  if (!apiKey) return {};
  return {
    [def.endpoints.authHeader || "Authorization"]:
      `${def.endpoints.authPrefix ?? "Bearer "}${apiKey}`,
  };
}

/** 取 `ProviderDef.models` 里本 kind 的声明转成静态条目；只有文本模型会带 `supportsVision`。 */
function staticModels(def: ProviderDef, kind: ModelKind): DiscoveredProviderModel[] {
  return def.models
    .filter((model) => model.kind === kind)
    .map((model) => ({
      kind,
      name: model.name,
      modelName: model.modelName,
      source: "static" as const,
      ...(model.kind === "text" && model.supportsVision ? { supportsVision: true } : {}),
    }));
}
