/**
 * 识别传输契约（D-808）：全部走注入的 fetch 与有界读取器，不访问真实识别服务。
 */
import {
  type ProviderConfig,
  type ProviderDef,
  TRANSCRIPTION_RESPONSE_MAX_BYTES,
  TRANSCRIPTION_UPLOAD_MAX_BYTES,
} from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { providerEndpointUrl, providerModelListingUrl } from "../baseUrl.js";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  type BoundedBodyReader,
  TranscriptionError,
  type TranscriptionErrorCode,
  createTranscriptionTransport,
} from "../transcription.js";

const builtin = BUILTIN_PROVIDERS.find((def) => def.id === "generic-transcription") as ProviderDef;

function definition(model: Record<string, unknown> = {}): ProviderDef {
  return {
    ...builtin,
    models: [
      {
        kind: "transcription",
        name: "Test",
        modelName: "asr-1",
        responseShape: "text",
        languages: [],
        ...model,
      },
    ],
  } as ProviderDef;
}

function config(inputValues: Record<string, string> = {}): ProviderConfig {
  return {
    id: "cfg_1",
    providerId: "generic-transcription",
    enabled: true,
    concurrency: null,
    rateLimitPerMin: null,
    inputValues: { baseUrl: "http://127.0.0.1:9000/v1", apiKey: "secret-key", ...inputValues },
    enabledModels: [],
    lastTestAt: null,
    lastTestOk: null,
  };
}

interface Captured {
  url: string;
  init: RequestInit;
  form: FormData;
}

function fakeFetch(
  respond: (call: Captured) => Response | Promise<Response> | Error,
  calls: Captured[] = [],
): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const call = { url, init, form: init.body as FormData };
    calls.push(call);
    const result = await respond(call);
    if (result instanceof Error) throw result;
    return result;
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** 测试用有界读取器：按字节上限截断式拒绝，行为与宿主的 `readResponseBytes` 同形。 */
const readBody: BoundedBodyReader = async (response, maxBytes, resource) => {
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw Object.assign(new Error(`${resource} is too large`), { code: "resource_too_large" });
  }
  return bytes;
};

const audio = new Uint8Array([1, 2, 3, 4]);

async function codeOf(promise: Promise<unknown>): Promise<TranscriptionErrorCode> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TranscriptionError) return error.code;
    throw error;
  }
  throw new Error("expected TranscriptionError");
}

describe("createTranscriptionTransport request", () => {
  it("sends multipart fields and the declared auth header", async () => {
    const calls: Captured[] = [];
    const transport = createTranscriptionTransport(definition(), config(), {
      fetchImpl: fakeFetch(() => json({ text: "hello" }), calls),
      readBody,
    });
    const result = await transport.transcribe({ audio, contentType: "audio/wav", model: "asr-1" });

    expect(result).toEqual({ text: "hello", segments: null, language: null });
    const [call] = calls;
    expect(call?.url).toBe("http://127.0.0.1:9000/v1/audio/transcriptions");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.headers).toEqual({ Authorization: "Bearer secret-key" });
    const file = call?.form.get("file") as File;
    expect(file.name).toBe("audio.wav");
    expect(file.type).toBe("audio/wav");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(audio);
    expect(call?.form.get("model")).toBe("asr-1");
    expect(call?.form.get("response_format")).toBe("json");
    expect(call?.form.has("language")).toBe(false);
  });

  it("omits the auth header when the api key is empty and honors a custom header", async () => {
    const calls: Captured[] = [];
    const transport = createTranscriptionTransport(definition(), config({ apiKey: "" }), {
      fetchImpl: fakeFetch(() => json({ text: "x" }), calls),
      readBody,
    });
    await transport.transcribe({ audio, contentType: "audio/wav", model: "asr-1" });
    expect(calls[0]?.init.headers).toEqual({});

    const custom: ProviderDef = {
      ...definition(),
      endpoints: { ...builtin.endpoints, authHeader: "x-api-key", authPrefix: "" },
    };
    const keyed = createTranscriptionTransport(custom, config(), {
      fetchImpl: fakeFetch(() => json({ text: "x" }), calls),
      readBody,
    });
    await keyed.transcribe({ audio, contentType: "audio/wav", model: "asr-1" });
    expect(calls[1]?.init.headers).toEqual({ "x-api-key": "secret-key" });
  });

  it("requests the detailed json shape only when the model declares segments", async () => {
    const calls: Captured[] = [];
    const transport = createTranscriptionTransport(
      definition({ responseShape: "segments" }),
      config(),
      { fetchImpl: fakeFetch(() => json({ text: "x" }), calls), readBody },
    );
    await transport.transcribe({ audio, contentType: "audio/wav", model: "asr-1" });
    expect(calls[0]?.form.get("response_format")).toBe("verbose_json");
  });

  it("does not send language when the model declares none; validates against declared languages", async () => {
    const calls: Captured[] = [];
    const respond = () => json({ text: "x" });
    const plain = createTranscriptionTransport(definition(), config(), {
      fetchImpl: fakeFetch(respond, calls),
      readBody,
    });
    await plain.transcribe({ audio, contentType: "audio/wav", model: "asr-1", language: "zh" });
    expect(calls[0]?.form.has("language")).toBe(false);

    const declared = createTranscriptionTransport(
      definition({ languages: ["zh", "en"] }),
      config(),
      { fetchImpl: fakeFetch(respond, calls), readBody },
    );
    await declared.transcribe({ audio, contentType: "audio/wav", model: "asr-1", language: "zh" });
    expect(calls[1]?.form.get("language")).toBe("zh");
    await declared.transcribe({ audio, contentType: "audio/wav", model: "asr-1" });
    expect(calls[2]?.form.has("language")).toBe(false);

    const before = calls.length;
    expect(
      await codeOf(
        declared.transcribe({ audio, contentType: "audio/wav", model: "asr-1", language: "ja" }),
      ),
    ).toBe("transcription_language_unsupported");
    expect(calls).toHaveLength(before);
  });

  it("refuses an oversize upload without sending a request", async () => {
    const calls: Captured[] = [];
    const transport = createTranscriptionTransport(definition(), config(), {
      fetchImpl: fakeFetch(() => json({ text: "x" }), calls),
      readBody,
    });
    const tooBig = { byteLength: TRANSCRIPTION_UPLOAD_MAX_BYTES + 1 } as Uint8Array;
    expect(
      await codeOf(
        transport.transcribe({ audio: tooBig, contentType: "audio/wav", model: "asr-1" }),
      ),
    ).toBe("transcription_audio_too_large");
    expect(calls).toHaveLength(0);
  });

  it("requires a base URL before doing anything", () => {
    const empty = config();
    empty.inputValues = { apiKey: "k" };
    expect(() =>
      createTranscriptionTransport(definition(), empty, {
        fetchImpl: fakeFetch(() => json({})),
        readBody,
      }),
    ).toThrow(/requires a base URL/);
  });

  it("forwards the abort signal to the request", async () => {
    const calls: Captured[] = [];
    const controller = new AbortController();
    const transport = createTranscriptionTransport(definition(), config(), {
      fetchImpl: fakeFetch(() => json({ text: "x" }), calls),
      readBody,
    });
    await transport.transcribe({
      audio,
      contentType: "audio/wav",
      model: "asr-1",
      signal: controller.signal,
    });
    expect(calls[0]?.init.signal).toBe(controller.signal);
  });
});

describe("createTranscriptionTransport errors", () => {
  const run = (response: Response | Error) =>
    createTranscriptionTransport(definition(), config(), {
      fetchImpl: fakeFetch(() => response),
      readBody,
    }).transcribe({ audio, contentType: "audio/wav", model: "asr-1" });

  it("maps 4xx to rejected with status and a truncated message, never echoing credentials", async () => {
    const error = await run(new Response(`bad request ${"x".repeat(900)}`, { status: 400 })).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(TranscriptionError);
    const failure = error as TranscriptionError;
    expect(failure.code).toBe("transcription_rejected");
    expect(failure.status).toBe(400);
    expect(failure.message.length).toBeLessThanOrEqual(500);
    expect(failure.message).not.toContain("secret-key");
    expect(failure.message).not.toContain("Authorization");
  });

  it("maps 408 / 409 / 425 / 429 / 5xx and network failures to unreachable", async () => {
    for (const status of [408, 409, 425, 429, 500, 502, 503]) {
      expect(await codeOf(run(new Response("busy", { status })))).toBe("transcription_unreachable");
    }
    expect(await codeOf(run(new Error("ECONNREFUSED")))).toBe("transcription_unreachable");
    for (const status of [400, 401, 403, 404, 413, 422]) {
      expect(await codeOf(run(new Response("no", { status })))).toBe("transcription_rejected");
    }
  });

  it("reports a malformed or wrongly shaped body as response_invalid", async () => {
    expect(await codeOf(run(new Response("not json", { status: 200 })))).toBe(
      "transcription_response_invalid",
    );
    expect(await codeOf(run(json({ text: 42 })))).toBe("transcription_response_invalid");
    expect(await codeOf(run(json(["x"])))).toBe("transcription_response_invalid");
    expect(await codeOf(run(json({})))).toBe("transcription_response_invalid");
  });

  it("lets the injected bounded reader reject an oversize response with resource_too_large", async () => {
    let requestedLimit = 0;
    let requestedResource = "";
    const transport = createTranscriptionTransport(definition(), config(), {
      fetchImpl: fakeFetch(() => json({ text: "x" })),
      readBody: async (_response, maxBytes, resource) => {
        requestedLimit = maxBytes;
        requestedResource = resource;
        throw Object.assign(new Error("too large"), { code: "resource_too_large" });
      },
    });
    await expect(
      transport.transcribe({ audio, contentType: "audio/wav", model: "asr-1" }),
    ).rejects.toMatchObject({ code: "resource_too_large" });
    expect(requestedLimit).toBe(TRANSCRIPTION_RESPONSE_MAX_BYTES);
    expect(requestedResource).toBe("transcription_response");
  });
});

describe("createTranscriptionTransport response shapes", () => {
  const segmentsModel = { responseShape: "segments" };
  const run = (model: Record<string, unknown>, body: unknown) =>
    createTranscriptionTransport(definition(model), config(), {
      fetchImpl: fakeFetch(() => json(body)),
      readBody,
    }).transcribe({ audio, contentType: "audio/wav", model: "asr-1" });

  it("converts declared segments from seconds to rounded milliseconds and drops invalid ones", async () => {
    const result = await run(segmentsModel, {
      text: "a b c",
      language: "zh",
      segments: [
        { start: 0, end: 1.2345, text: "a" },
        { start: 1.5, end: 1.5, text: "empty span" },
        { start: -1, end: 2, text: "negative" },
        { start: 2, end: 3, text: 7 },
        { start: "2", end: 3, text: "stringy" },
        { start: 3.0004, end: 4.9996, text: " c " },
      ],
    });
    expect(result.text).toBe("a b c");
    expect(result.language).toBe("zh");
    expect(result.segments).toEqual([
      { startMs: 0, endMs: 1235, text: "a" },
      { startMs: 3000, endMs: 5000, text: "c" },
    ]);
  });

  it("sets segments to null when every segment is invalid or the field is absent", async () => {
    expect(
      (await run(segmentsModel, { text: "x", segments: [{ start: 1, end: 0, text: "bad" }] }))
        .segments,
    ).toBeNull();
    expect((await run(segmentsModel, { text: "x", segments: [] })).segments).toBeNull();
    expect((await run(segmentsModel, { text: "x" })).segments).toBeNull();
  });

  it("takes only the full text when the model declares text, even if segments are present", async () => {
    const result = await run(
      { responseShape: "text" },
      { text: "whole", segments: [{ start: 0, end: 1, text: "ignored" }] },
    );
    expect(result).toEqual({ text: "whole", segments: null, language: null });
  });
});

describe("endpoint urls", () => {
  it("adds /v1 on a bare host like speech services and derives the model listing url", () => {
    const def = definition();
    const bare = config({ baseUrl: "http://127.0.0.1:9000" });
    expect(providerEndpointUrl(def, bare, def.endpoints.submitPath)).toBe(
      "http://127.0.0.1:9000/v1/audio/transcriptions",
    );
    expect(providerModelListingUrl(def, bare)).toBe("http://127.0.0.1:9000/v1/models");
    const prefixed = config({ baseUrl: "https://gateway.test/api/v1" });
    expect(providerEndpointUrl(def, prefixed, def.endpoints.submitPath)).toBe(
      "https://gateway.test/api/v1/audio/transcriptions",
    );
    expect(providerModelListingUrl(def, prefixed)).toBe("https://gateway.test/api/v1/models");
  });
});
