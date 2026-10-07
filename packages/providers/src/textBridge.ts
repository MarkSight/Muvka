/**
 * 文本模型的 provider 桥接：构造 Vercel AI SDK 的 `LanguageModel`，并在 OpenAI 兼容的 HTTP 出口处
 * 把本地图片物化成 data URL 再发出去。
 *
 * 数据通道：`resolveTextModel` → AI SDK provider → `createOpenAICompatibleFetch` 包一层 fetch → 远端。
 * 边界：本模块只管文本模型的传输与图片物化；图片/视频生成各有自己的 transport。
 * 不变量：张数与累计字节数在发请求前判定，超限直接抛错，不会发出半个请求；没有图片的请求原样转发。
 */

import { readFile } from "node:fs/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createMiniMax } from "@ai-sdk/minimax";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import type { LanguageModel } from "ai";
import { providerBaseUrl } from "./baseUrl.js";
import { specializeDefForModel } from "./specialize.js";

/**
 * OpenAI 兼容出口单请求允许的图片张数上限；超过抛 `vision_image_count_exceeded` 并中止请求。
 * 数值 4 的出处未核实（仓库内没有记录），改动前先确认目标端点真实的限制。
 */
export const OPENAI_COMPATIBLE_MAX_IMAGES = 4;
/**
 * OpenAI 兼容出口单请求允许的图片总字节数上限，单位 bytes，按物化后大小累计；超过抛
 * `vision_image_bytes_exceeded`。数值出处未核实，见上一条。
 */
export const OPENAI_COMPATIBLE_MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/** 把本地图片路径转换成 provider 能取到的位置（data URL 或公网 URL）；默认原样返回。 */
type MaterializeForProvider = (value: string) => string;

/**
 * 给 OpenAI 兼容调用包一层 fetch：在 HTTP 出口加本地图片边界。
 *
 * 没有图片 part 的请求原样转发，body 一个字节都不改，让稳定的文本前缀与 provider payload 快照保持稳定。
 * 图片超限时抛错，调用方按请求失败处理。
 */
export function createOpenAICompatibleFetch(
  fetchImpl: typeof fetch,
  materializeForProvider: MaterializeForProvider = (value) => value,
): typeof fetch {
  return async (input, init) => {
    if (!init || typeof init.body !== "string") return fetchImpl(input, init);
    const body = init.body;
    const prepared = await prepareVisionRequest(body, materializeForProvider);
    return prepared === body
      ? fetchImpl(input, init)
      : fetchImpl(input, { ...init, body: prepared });
  };
}

/**
 * 扫描 body 里所有 `image_url` part 并物化本地图片，返回改写后的 JSON 字符串。
 *
 * 返回原字符串表示没有需要改的地方（没有图片，或按 URL 判定无需物化），调用方据此跳过重新序列化。
 * 张数与累计字节数在这里判定，超限抛错；`data:`/`http(s):`/`blob:` 开头的 URL 原样保留，
 * 只有本地路径才读文件转 base64。函数会就地改写 `payload`，但只有真的改了才返回新字符串。
 */
async function prepareVisionRequest(
  body: string,
  materializeForProvider: MaterializeForProvider,
): Promise<string> {
  const payload = JSON.parse(body) as Record<string, unknown>;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  let imageCount = 0;
  let imageBytes = 0;
  let changed = false;

  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!isRecord(part) || part.type !== "image_url" || !isRecord(part.image_url)) continue;
      const url = part.image_url.url;
      if (typeof url !== "string" || !url) continue;
      imageCount += 1;
      if (imageCount > OPENAI_COMPATIBLE_MAX_IMAGES) {
        throw new Error(`vision_image_count_exceeded: maximum ${OPENAI_COMPATIBLE_MAX_IMAGES}`);
      }
      const materialized = await materializeImage(url, materializeForProvider);
      imageBytes += materialized.bytes;
      if (imageBytes > OPENAI_COMPATIBLE_MAX_IMAGE_BYTES) {
        throw new Error(
          `vision_image_bytes_exceeded: maximum ${OPENAI_COMPATIBLE_MAX_IMAGE_BYTES}`,
        );
      }
      if (materialized.url !== url) {
        part.image_url.url = materialized.url;
        changed = true;
      }
    }
  }

  return imageCount > 0 && changed ? JSON.stringify(payload) : body;
}

/**
 * 把一张图片的位置物化成 provider 取得到的形状：已经是 `http(s):`/`blob:`/`data:` 的直接用
 * （data URL 会算字节数），否则先过 `materializeForProvider`，仍不是 URL 就当本地文件读成
 * `data:<mediaType>;base64,…`。
 *
 * 返回的 `bytes` 是物化后的字节数，用于累计上限；远端 URL 记 0，不占字节预算。
 */
async function materializeImage(
  url: string,
  materializeForProvider: MaterializeForProvider,
): Promise<{ url: string; bytes: number }> {
  if (/^(?:https?:|blob:)/i.test(url)) return { url, bytes: 0 };
  if (/^data:/i.test(url)) return { url, bytes: dataUrlBytes(url) };

  const path = materializeForProvider(url);
  if (/^(?:https?:|blob:|data:)/i.test(path)) return { url: path, bytes: dataUrlBytes(path) };
  const bytes = await readFile(path);
  const mediaType = imageMediaType(path);
  return { url: `data:${mediaType};base64,${bytes.toString("base64")}`, bytes: bytes.byteLength };
}

/** 估算 data URL 的字节数：base64 段按解码后的长度算，纯文本段按 URI 解码后的 UTF-8 长度算；没有逗号返回 0。 */
function dataUrlBytes(url: string): number {
  const comma = url.indexOf(",");
  if (comma < 0) return 0;
  const metadata = url.slice(0, comma);
  const data = url.slice(comma + 1);
  if (/;base64$/i.test(metadata)) return Buffer.from(data, "base64").byteLength;
  return new TextEncoder().encode(decodeURIComponent(data)).byteLength;
}

/**
 * 由扩展名推断图片 MIME 类型；认不出的一律按 `image/png` 兜底，只影响声明值。
 * 查询串与 hash 片段不参与判定。
 */
function imageMediaType(path: string): string {
  const extension = path.match(/\.([a-z0-9]+)(?:[?#].*)?$/i)?.[1]?.toLowerCase();
  return (
    (
      {
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
        gif: "image/gif",
        avif: "image/avif",
      } as Record<string, string>
    )[extension ?? ""] ?? "image/png"
  );
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 从声明式 provider 配置解析出 Vercel AI SDK 的 `LanguageModel`；仓库里只有这一处构造文本 transport。
 *
 * 先按模型折叠 transport/endpoints（多模态 provider 的文本模型可能跑在别的 transport/endpoint 上）。
 * `openai_compatible` 解析不出 baseUrl 时抛错，其余未知 transport 也抛错。`fetchImpl` 与
 * `materializeForProvider` 只作用于 OpenAI 兼容分支，供调用方注入代理或本地图片物化。
 */
export function resolveTextModel(
  providerDef: ProviderDef,
  config: ProviderConfig,
  modelName: string,
  fetchImpl?: typeof fetch,
  materializeForProvider?: MaterializeForProvider,
): LanguageModel {
  // 多模态 provider 的文本模型可能跑在与图片/视频模型不同的 transport/endpoint 上，读这两个字段前先折叠到本模型。
  const def = specializeDefForModel(providerDef, modelName);
  const apiKey = config.inputValues.apiKey ?? "";
  const baseUrl = providerBaseUrl(def, config);

  switch (def.transport) {
    case "anthropic": {
      const anthropic = createAnthropic({
        apiKey,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      return anthropic(modelName);
    }
    case "minimax": {
      const minimax = createMiniMax({
        apiKey,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      return minimax(modelName);
    }
    case "openai_compatible": {
      if (!baseUrl) throw new Error(`Provider ${def.id} requires a base URL`);
      // 鉴权头由连接自己声明（设置页的「API 格式」写的就是这两个字段）：Ark/OpenAI 是
      // `Authorization: Bearer <key>`，Anthropic 兼容的网关是 `x-api-key: <key>` 且没有前缀。
      // SDK 只认 `apiKey` 并固定拼 `Authorization: Bearer`，所以声明成别的头时不能再把 apiKey
      // 交给它——否则请求里会同时出现两个鉴权头，有些网关见到不认识的鉴权头会直接 401。
      const authHeader = def.endpoints.authHeader || "Authorization";
      const authPrefix = def.endpoints.authPrefix ?? "Bearer ";
      const provider = createOpenAICompatible({
        name: def.id,
        ...(authHeader === "Authorization" ? { apiKey } : {}),
        baseURL: baseUrl,
        // 显式声明的头排在 SDK 自己那个之后，所以声明的前缀（例如 `Token `）也真正生效。
        ...(apiKey ? { headers: { [authHeader]: `${authPrefix}${apiKey}` } } : {}),
        fetch: createOpenAICompatibleFetch(fetchImpl ?? globalThis.fetch, materializeForProvider),
      });
      return provider(modelName);
    }
    default:
      throw new Error(`Transport ${def.transport} does not serve text models`);
  }
}
