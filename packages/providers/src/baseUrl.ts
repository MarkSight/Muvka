/**
 * provider base URL 解析：决定一次请求实际打到哪个地址。
 *
 * 用于所有走 HTTP 的适配器（模型发现、文本桥、参考图上传、状态检查、视频提交）。
 * 有的 model 跑在同一台部署机的另一个实例上（MiniMax H3 Config A 的 ComfyUI 走 8191 负载均衡
 * 网关，provider 默认是 8188），因此在 `builtin.ts` 里单独声明了 `endpoints.baseUrl`。
 * 这种 model 只借它的端口：host 用用户连接里配置的地址——单用连接地址会打到错误的实例，
 * 单用 model 的字面地址又会丢开用户自己填的入口（未必从部署机本机访问）。
 */
import type { ModelDef, ProviderConfig, ProviderDef } from "@muvka/shared";

/**
 * 解析 model 实际使用的 base URL，优先级：model 端点与用户地址做端口拼接 → model 端点 →
 * 用户配置 → def 的默认端点。
 *
 * `config` 可以为 null（未配置连接时用 def 默认值）。地址只在能同时解析出 host 与 port 时拼接，
 * 解析失败就退回上面的顺序，不猜值。
 */
export function providerBaseUrl(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  model?: Pick<ModelDef, "endpoints"> | null,
) {
  // 标记 `fixed` 的 baseUrl 输入（云厂商官方端点）归 def 所有：这个字段隐藏之前存下的旧值
  // 不能再生效，否则用户会把请求打到失效的代理地址。
  const fixedBaseUrl = def.inputs.some((input) => input.key === "baseUrl" && input.fixed);
  const userBaseUrl = fixedBaseUrl ? undefined : config?.inputValues.baseUrl;
  const modelBaseUrl = model?.endpoints?.baseUrl;
  if (modelBaseUrl && userBaseUrl) {
    try {
      const modelUrl = new URL(modelBaseUrl);
      const merged = new URL(userBaseUrl);
      merged.port = modelUrl.port;
      return normalizeProviderBaseUrl(def, merged.toString());
    } catch {
      // 两个 URL 有一个解析不了（相对值、占位符）就走到下面的优先级顺序，不盲目拼接。
    }
  }
  // 拼接不可用时的顺序：model 自带端点 → 用户配置 → def 默认。
  const raw = modelBaseUrl || userBaseUrl || def.endpoints.baseUrl;
  return normalizeProviderBaseUrl(def, raw);
}

/**
 * 收尾处理：去掉首尾空白与结尾斜杠。空串保持空串，调用方据此判断「没配 base URL」。
 *
 * LM Studio 走 OpenAI 兼容路由，baseUrl 需要带 `/v1`（`builtin.ts` 的默认值就是
 * `…:1234/v1`），所以用户只填主机、路径为空或 `/` 时在这里补上；默认 /audio/speech 的语音服务与
 * /audio/transcriptions 的识别服务同样在根主机上补 /v1。其他 OpenAI 兼容服务
 * （含自建网关）的前缀各不相同，不替用户猜。
 */
export function normalizeProviderBaseUrl(def: ProviderDef, raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (
    (def.transport === "openai_compatible" && def.id === "lmstudio") ||
    (def.transport === "generic_tts" && def.endpoints.submitPath === "/audio/speech") ||
    (def.transport === "generic_transcription" &&
      def.endpoints.submitPath === "/audio/transcriptions")
  ) {
    try {
      const url = new URL(trimmed);
      if (url.pathname === "" || url.pathname === "/") {
        url.pathname = "/v1";
        return url.toString().replace(/\/+$/, "");
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** 模型列表与 TTS 提交共享 API 前缀；不把用户已填的 /v1 再追加一次。 */
export function providerModelListingUrl(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
): string | null {
  const baseUrl = providerBaseUrl(def, config);
  if (!baseUrl) return null;
  switch (def.transport) {
    case "openai_compatible":
    case "openai_image":
    case "seedance_ark":
      return joinProviderUrl(baseUrl, "/models");
    case "generic_tts": {
      const speechUrl = providerEndpointUrl(def, config, def.endpoints.submitPath);
      if (speechUrl.endsWith("/audio/speech"))
        return `${speechUrl.slice(0, -"/audio/speech".length)}/models`;
      return joinProviderUrl(baseUrl, "/models");
    }
    case "generic_transcription": {
      const transcriptionUrl = providerEndpointUrl(def, config, def.endpoints.submitPath);
      if (transcriptionUrl.endsWith("/audio/transcriptions"))
        return `${transcriptionUrl.slice(0, -"/audio/transcriptions".length)}/models`;
      return joinProviderUrl(baseUrl, "/models");
    }
    default:
      return null;
  }
}

/**
 * 剥掉 `baseUrl` 末尾与 `path` 重复的尾段（含连续多段与大小写变体），返回干净 base。
 *
 * 为什么存在：传输契约是「总是把 submitPath 追加到 base 之后」，用户把官网示例里的
 * 完整端点（如 `…/api/v3/images/generations`）粘进 Base URL 时，请求会打到
 * `…/images/generations/images/generations`——鉴权放行后网关对畸形路径回 500/404，
 * 表象像 provider 故障，用户无从定位（2026-10-08 火山 agent plan 事故，
 * docs/designs/2026-10-08-端点路径重复自愈.md）。base 以待追加路径结尾时不存在
 * 「尾段出自本意」的可用解释，所以这里允许自动剥除；剩余部分不再形如带 scheme 的
 * URL 时停止，防止把 `https://host` 剥成 `https:`。
 * 大小写不敏感：粘贴来源常改写大小写；剥除用原串切片，追加仍用声明路径原文。
 */
export function withoutTrailingPath(baseUrl: string, path: string): string {
  const trimmedPath = path.trim().replace(/\/+$/, "");
  if (!trimmedPath || trimmedPath === "/") return baseUrl;
  let base = baseUrl.trim().replace(/\/+$/, "");
  const suffix = trimmedPath.toLowerCase();
  while (base.toLowerCase().endsWith(suffix)) {
    const candidate = base.slice(0, base.length - suffix.length).replace(/\/+$/, "");
    if (!candidate.includes("://")) break;
    base = candidate;
  }
  return base;
}

/**
 * 组装「base + path」的请求 URL：先经 {@link withoutTrailingPath} 剥掉重复尾段再拼接。
 * `path` 原样追加（厂商路径可能不带前导 `/`，由调用方保持既有拼接口径）。
 */
export function joinProviderUrl(baseUrl: string, path: string): string {
  return `${withoutTrailingPath(baseUrl, path)}${path}`;
}

/** TTS 的历史定义可能自带 /v1；用户填写 API 前缀时只拼接一次版本路径。 */
export function providerEndpointUrl(
  def: ProviderDef,
  config: ProviderConfig | null | undefined,
  path: string,
): string {
  const baseUrl = providerBaseUrl(def, config);
  const effectivePath =
    def.transport === "generic_tts" && baseUrl.endsWith("/v1") && path.startsWith("/v1/")
      ? path.slice("/v1".length)
      : path;
  return joinProviderUrl(baseUrl, effectivePath);
}
