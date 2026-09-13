import { readFile } from "node:fs/promises";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createMiniMax } from "@ai-sdk/minimax";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ProviderConfig, ProviderDef } from "@markartland/shared";
import type { LanguageModel } from "ai";
import { providerBaseUrl } from "./baseUrl.js";
import { specializeDefForModel } from "./specialize.js";

export const OPENAI_COMPATIBLE_MAX_IMAGES = 4;
export const OPENAI_COMPATIBLE_MAX_IMAGE_BYTES = 12 * 1024 * 1024;

type MaterializeForProvider = (value: string) => string;

/**
 * Add the local-image boundary at the OpenAI-compatible HTTP edge. Requests
 * without image parts are forwarded with their original body untouched so
 * stable text prefixes and provider payload snapshots remain stable.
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

function dataUrlBytes(url: string): number {
  const comma = url.indexOf(",");
  if (comma < 0) return 0;
  const metadata = url.slice(0, comma);
  const data = url.slice(comma + 1);
  if (/;base64$/i.test(metadata)) return Buffer.from(data, "base64").byteLength;
  return new TextEncoder().encode(decodeURIComponent(data)).byteLength;
}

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
 * Resolve a Vercel AI SDK LanguageModel from a declarative provider config.
 * This is the only place text-model transports are constructed.
 */
export function resolveTextModel(
  providerDef: ProviderDef,
  config: ProviderConfig,
  modelName: string,
  fetchImpl?: typeof fetch,
  materializeForProvider?: MaterializeForProvider,
): LanguageModel {
  // A multimodal provider may serve text on a different transport/endpoint than
  // its image/video models; specialize to this model before reading either.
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
      const provider = createOpenAICompatible({
        name: def.id,
        apiKey,
        baseURL: baseUrl,
        fetch: createOpenAICompatibleFetch(fetchImpl ?? globalThis.fetch, materializeForProvider),
      });
      return provider(modelName);
    }
    default:
      throw new Error(`Transport ${def.transport} does not serve text models`);
  }
}
