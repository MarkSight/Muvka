import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AppliedModelParameter,
  type ModelParameterSpec,
  ModelParameterSpecListSchema,
  type ProviderConfig,
  visibleModelParameterSpecs,
} from "@muvka/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  IMAGE_SYNC_RESERVED_BODY_KEYS,
  ModelParameterWireError,
  applyModelParameters,
} from "../modelParameterWire.js";
import { runOpenAiImage } from "../openaiImage.js";
import {
  VENDOR_VIDEO_RESERVED_BODY_KEYS,
  type VendorVideoTransport,
  type VideoJobParams,
  buildHailuoBody,
  buildKlingRequest,
  buildSeedanceBody,
  buildViduRequest,
  buildWanBody,
  submitVendorVideoJob,
} from "../vendorVideo.js";
import { seedanceParams, viduParams } from "./fixtures/generationContracts.js";

/*
 * D-1202 / D-1206 守卫：内置模型的专属参数声明必须可兑现。
 * 本文件被自身的证据 tripwire 扫描：`builtin.ts` 的 `evidence.ref` 以「文件路径#用例名」指向本文件，
 * 改用例名必须同步改声明，否则「ref 指向的用例存在」一条会红。
 * 三语字典按源码文本核对（不 import web 包，避免 providers 反向依赖 web）。
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const DICTIONARY_SOURCE = readFileSync(
  resolve(REPO_ROOT, "apps/web/src/lib/i18n/dictionaries.ts"),
  "utf8",
);

/** 允许声明非空 parameters 的传输：五个厂商视频传输与图片同步传输（有写入点）。 */
const PARAMETER_TRANSPORTS: ReadonlySet<string> = new Set([
  "seedance_ark",
  "minimax_video",
  "vidu_video",
  "dashscope_video",
  "kling_video",
  "openai_image",
]);

const VENDOR_TRANSPORTS = Object.keys(VENDOR_VIDEO_RESERVED_BODY_KEYS) as VendorVideoTransport[];

function declaredSpecs(): {
  providerId: string;
  transport: string;
  modelName: string;
  spec: ModelParameterSpec;
}[] {
  const out: ReturnType<typeof declaredSpecs> = [];
  for (const def of BUILTIN_PROVIDERS) {
    for (const model of def.models) {
      if (model.kind !== "video" && model.kind !== "image") continue;
      for (const spec of model.parameters ?? []) {
        out.push({
          providerId: def.id,
          transport: def.transport,
          modelName: model.modelName,
          spec,
        });
      }
    }
  }
  return out;
}

/** 取 `const <name>` 开头的字典块源码（en / zh / ja 三块的起点标记）。 */
function dictionaryBlock(locale: "en" | "zh" | "ja"): string {
  const start =
    locale === "en"
      ? DICTIONARY_SOURCE.indexOf("const en = {")
      : DICTIONARY_SOURCE.indexOf(`const ${locale}: Dict = {`);
  expect(start).toBeGreaterThan(-1);
  const next = [
    "const en = {",
    "const zh: Dict = {",
    "const ja: Dict = {",
    "export const DICTIONARIES",
  ]
    .map((marker) => DICTIONARY_SOURCE.indexOf(marker, start + 10))
    .filter((index) => index > start)
    .sort((a, b) => a - b)[0];
  return DICTIONARY_SOURCE.slice(start, next ?? DICTIONARY_SOURCE.length);
}

function labelKeysOf(spec: ModelParameterSpec): string[] {
  return [
    spec.labelKey,
    ...(spec.helpKey ? [spec.helpKey] : []),
    ...(spec.type === "enum" ? spec.options.map((option) => option.labelKey) : []),
  ];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const VIDU_DEF = BUILTIN_PROVIDERS.find((def) => def.id === "vidu");
if (!VIDU_DEF) throw new Error("missing vidu builtin");
const VIDU_CONFIG: ProviderConfig = {
  id: "cfg_vidu",
  providerId: "vidu",
  enabled: true,
  concurrency: null,
  rateLimitPerMin: null,
  inputValues: { apiKey: "vidu-test-key", baseUrl: "https://vidu.example.test/ent/v2" },
  enabledModels: [],
  lastTestAt: null,
  lastTestOk: null,
};

const AUDIO_TYPE: AppliedModelParameter = {
  key: "audioKind",
  wireKey: "audio_type",
  value: "sfx",
};

describe("内置模型专属参数声明守卫（D-1202）", () => {
  it("每个模型的 parameters 通过规格列表 schema", () => {
    for (const { spec, providerId, modelName } of declaredSpecs()) {
      const parsed = ModelParameterSpecListSchema.safeParse([spec]);
      expect(parsed.success, `${providerId}/${modelName}/${spec.key}`).toBe(true);
    }
    for (const def of BUILTIN_PROVIDERS) {
      for (const model of def.models) {
        if (model.kind !== "video" && model.kind !== "image") continue;
        expect(
          ModelParameterSpecListSchema.safeParse(model.parameters ?? []).success,
          `${def.id}/${model.modelName}`,
        ).toBe(true);
      }
    }
  });

  it("只有接入 applyModelParameters 的传输可以声明非空 parameters", () => {
    for (const def of BUILTIN_PROVIDERS) {
      for (const model of def.models) {
        const parameters = "parameters" in model ? (model.parameters ?? []) : [];
        if (parameters.length === 0) continue;
        expect(PARAMETER_TRANSPORTS.has(def.transport), `${def.id} (${def.transport})`).toBe(true);
      }
    }
  });

  it("wireKey 不落在该传输的保留键集合里", () => {
    for (const { transport, spec, providerId, modelName } of declaredSpecs()) {
      const reserved =
        transport === "openai_image"
          ? IMAGE_SYNC_RESERVED_BODY_KEYS
          : VENDOR_VIDEO_RESERVED_BODY_KEYS[transport as VendorVideoTransport];
      expect(reserved, `${providerId}/${modelName} 的传输没有保留键集合`).toBeDefined();
      expect(reserved.has(spec.wireKey), `${providerId}/${modelName}/${spec.wireKey}`).toBe(false);
    }
  });

  it("保留键集合覆盖 builder 的真实输出（防漏项）", () => {
    const rich = (overrides: Partial<VideoJobParams>): VideoJobParams => ({
      modelName: "m",
      prompt: "p",
      negativePrompt: "n",
      firstFrame: "https://m/first.png",
      lastFrame: "https://m/last.png",
      referenceImages: [{ url: "https://m/r.png", role: "identity" }],
      durationSec: 5,
      resolution: "720p",
      aspect: "16:9",
      generateAudio: true,
      seed: 1,
      offPeak: true,
      returnLastFrame: true,
      ...overrides,
    });
    const bodies: [VendorVideoTransport, Record<string, unknown>][] = [
      [
        "seedance_ark",
        buildSeedanceBody(seedanceParams({ negativePrompt: "n", returnLastFrame: true })),
      ],
      [
        "minimax_video",
        buildHailuoBody(
          rich({ modelName: "MiniMax-H3", firstFrame: undefined, lastFrame: undefined }),
        ),
      ],
      ["minimax_video", buildHailuoBody(rich({ modelName: "MiniMax-Hailuo-H3" }))],
      [
        "minimax_video",
        buildHailuoBody(rich({ modelName: "MiniMax-Hailuo-2.3", referenceImages: undefined })),
      ],
      [
        "vidu_video",
        buildViduRequest(
          viduParams({
            mode: "first_last",
            firstFrame: "https://m/a.png",
            lastFrame: "https://m/b.png",
            negativePrompt: "n",
            seed: 1,
            generateAudio: true,
            offPeak: true,
          }),
        ).body,
      ],
      [
        "vidu_video",
        buildViduRequest(
          viduParams({
            mode: "reference",
            referenceImages: [{ url: "https://m/r.png", role: "identity" }],
          }),
        ).body,
      ],
      [
        "dashscope_video",
        buildWanBody(rich({ modelName: "wan2.7-i2v", referenceImages: undefined })),
      ],
      [
        "kling_video",
        buildKlingRequest(
          rich({
            modelName: "kling-3.0",
            firstFrame: undefined,
            lastFrame: undefined,
            referenceImages: undefined,
          }),
        ).body,
      ],
      [
        "kling_video",
        buildKlingRequest(rich({ modelName: "kling-3.0", referenceImages: undefined })).body,
      ],
    ];
    for (const [transport, body] of bodies) {
      for (const key of Object.keys(body)) {
        expect(VENDOR_VIDEO_RESERVED_BODY_KEYS[transport].has(key), `${transport}:${key}`).toBe(
          true,
        );
      }
    }
  });

  it("每条 contract_test 证据的 ref 指向存在的文件与用例名，且 mock 端点用例落实", async () => {
    const contractSpecs = declaredSpecs().filter(
      ({ spec }) => spec.evidence?.kind === "contract_test",
    );
    expect(contractSpecs.length).toBeGreaterThan(0);
    for (const { spec, providerId, modelName } of contractSpecs) {
      const ref = spec.evidence?.ref ?? "";
      const [file, itName] = ref.split("#");
      expect(
        file && itName,
        `${providerId}/${modelName}/${spec.key} 的 ref 形如 路径#用例名`,
      ).toBeTruthy();
      const absolute = resolve(REPO_ROOT, file ?? "");
      expect(existsSync(absolute), `${ref} 的文件不存在`).toBe(true);
      expect(readFileSync(absolute, "utf8").includes(`it("${itName}"`), `${ref} 的用例不存在`).toBe(
        true,
      );
    }
  });

  it("每个 labelKey / helpKey / 选项 labelKey 在 en / zh / ja 三块字典都存在", () => {
    const blocks = (["en", "zh", "ja"] as const).map((locale) => ({
      locale,
      source: dictionaryBlock(locale),
    }));
    for (const { spec } of declaredSpecs()) {
      for (const key of labelKeysOf(spec)) {
        for (const { locale, source } of blocks) {
          const declared = source.includes(`\n  "${key}":`) || source.includes(`\n  ${key}:`);
          expect(declared, `${locale} 缺 ${key}`).toBe(true);
        }
      }
    }
  });

  it("未核实（evidence 为 null）的规格不进入任何客户端投影", () => {
    const unverified: ModelParameterSpec = {
      key: "audioKind",
      wireKey: "audio_type",
      labelKey: "generation.modelParams.audioKind",
      type: "boolean",
      default: false,
      evidence: null,
    };
    expect(visibleModelParameterSpecs({ parameters: [unverified] }, {})).toEqual([]);
    expect(
      visibleModelParameterSpecs({ parameters: [unverified] }, { modeAgnosticOnly: true }),
    ).toEqual([]);
    const projected = visibleModelParameterSpecs(
      { parameters: declaredSpecs().map(({ spec }) => spec) },
      {},
    );
    for (const spec of projected) {
      expect(spec).not.toHaveProperty("wireKey");
      expect(spec).not.toHaveProperty("evidence");
    }
  });
});

describe("applyModelParameters 写入语义（D-1206）", () => {
  const reserved = new Set(["model", "prompt"]);

  it("写入顶层并按给定顺序保留值类型；空与缺省不改动请求体", () => {
    const body: Record<string, unknown> = { model: "m" };
    applyModelParameters(body, undefined, reserved, { nativeAudio: true });
    applyModelParameters(body, [], reserved, { nativeAudio: true });
    expect(body).toEqual({ model: "m" });
    applyModelParameters(
      body,
      [
        { key: "a", wireKey: "alpha", value: 3 },
        { key: "b", wireKey: "beta", value: false },
      ],
      reserved,
      { nativeAudio: true },
    );
    expect(body).toEqual({ model: "m", alpha: 3, beta: false });
  });

  it("撞保留键或 builder 已写键抛 model_parameter_reserved_key，且不覆盖原值", () => {
    const body: Record<string, unknown> = { model: "m", extra: "kept" };
    for (const wireKey of ["prompt", "extra"]) {
      const attempt = () =>
        applyModelParameters(body, [{ key: "x", wireKey, value: "hijack" }], reserved, {
          nativeAudio: true,
        });
      expect(attempt).toThrow(ModelParameterWireError);
      try {
        attempt();
      } catch (error) {
        expect((error as ModelParameterWireError).code).toBe("model_parameter_reserved_key");
        expect((error as ModelParameterWireError).retry).toEqual({ retry: false });
      }
    }
    expect(body).toEqual({ model: "m", extra: "kept" });
  });

  it("同批线上键重复按撞键处理", () => {
    expect(() =>
      applyModelParameters(
        {},
        [
          { key: "a", wireKey: "dup", value: 1 },
          { key: "b", wireKey: "dup", value: 2 },
        ],
        reserved,
        { nativeAudio: true },
      ),
    ).toThrow(/collides/);
  });

  it("native_audio 键在 nativeAudio=false 时抛 model_parameter_condition_unmet，而不是静默丢弃", () => {
    const body: Record<string, unknown> = {};
    expect(() =>
      applyModelParameters(body, [AUDIO_TYPE], reserved, {
        nativeAudio: false,
        nativeAudioWireKeys: new Set(["audio_type"]),
      }),
    ).toThrow(expect.objectContaining({ code: "model_parameter_condition_unmet" }));
    expect(body).toEqual({});
    // 非原生音轨条件的键不受 nativeAudio 影响。
    applyModelParameters(body, [{ key: "s", wireKey: "style", value: "x" }], reserved, {
      nativeAudio: false,
      nativeAudioWireKeys: new Set(["audio_type"]),
    });
    expect(body).toEqual({ style: "x" });
  });
});

describe("Vidu 音频子类型 mock 端点（D-1206）", () => {
  it("Vidu 音频子类型 audio_type 显式直通，缺省绝不出现", async () => {
    // 缺省：没有冻结参数时请求体绝不出现 audio_type，即使请求了原生音轨。
    const plain = buildViduRequest(viduParams({ mode: "text", generateAudio: true })).body;
    expect(plain.audio).toBe(true);
    expect("audio_type" in plain).toBe(false);

    // 显式直通：冻结参数经 applyModelParameters 落在请求体顶层。
    const withParameter = buildViduRequest(
      viduParams({ mode: "text", generateAudio: true, modelParameters: [AUDIO_TYPE] }),
    ).body;
    expect(withParameter.audio_type).toBe("sfx");

    // mock 端点：真实提交路径上请求体同样带出 audio_type，缺省时不带。
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ task_id: "task-1" });
    }) as typeof fetch;
    const submitted = await submitVendorVideoJob(
      "vidu_video",
      VIDU_DEF,
      VIDU_CONFIG,
      viduParams({ mode: "text", generateAudio: true, modelParameters: [AUDIO_TYPE] }),
      { fetchImpl },
    );
    expect(submitted).toEqual({ state: "accepted", jobId: "task-1" });
    await submitVendorVideoJob(
      "vidu_video",
      VIDU_DEF,
      VIDU_CONFIG,
      viduParams({ mode: "text", generateAudio: true }),
      { fetchImpl },
    );
    expect(bodies[0]?.audio_type).toBe("sfx");
    expect("audio_type" in (bodies[1] ?? {})).toBe(false);
  });

  it("generateAudio=false 时带 audioKind 抛错而不是静默丢弃，且请求从未发出", async () => {
    expect(() =>
      buildViduRequest(
        viduParams({ mode: "text", generateAudio: false, modelParameters: [AUDIO_TYPE] }),
      ),
    ).toThrow(expect.objectContaining({ code: "model_parameter_condition_unmet" }));
    let sent = false;
    const fetchImpl = (async () => {
      sent = true;
      return jsonResponse({ task_id: "x" });
    }) as typeof fetch;
    await expect(
      submitVendorVideoJob(
        "vidu_video",
        VIDU_DEF,
        VIDU_CONFIG,
        viduParams({ mode: "text", generateAudio: false, modelParameters: [AUDIO_TYPE] }),
        { fetchImpl },
      ),
    ).rejects.toBeInstanceOf(ModelParameterWireError);
    expect(sent).toBe(false);
  });

  it("参数线上键撞 builder 已写键时抛错，不覆盖标准字段", () => {
    expect(() =>
      buildViduRequest(
        viduParams({
          mode: "text",
          modelParameters: [{ key: "hijack", wireKey: "prompt", value: "x" }],
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "model_parameter_reserved_key" }));
  });
});

describe("图片同步传输写入（D-1206）", () => {
  const IMAGE_DEF = BUILTIN_PROVIDERS.find((def) => def.transport === "openai_image");
  if (!IMAGE_DEF) throw new Error("missing openai_image builtin");
  const config: ProviderConfig = {
    id: "cfg_img",
    providerId: IMAGE_DEF.id,
    enabled: true,
    concurrency: null,
    rateLimitPerMin: null,
    inputValues: { apiKey: "img-test-key", baseUrl: "https://img.example.test/v1" },
    enabledModels: [],
    lastTestAt: null,
    lastTestOk: null,
  };

  it("冻结参数写入请求体顶层，缺省时请求体与原请求一致", async () => {
    const sent: Record<string, unknown>[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ data: [{ url: "https://img.example.test/a.png" }] });
    }) as typeof fetch;
    const request = { model: "m", prompt: "p", size: "1024x1024" };
    await runOpenAiImage(IMAGE_DEF, config, request, { fetchImpl });
    await runOpenAiImage(IMAGE_DEF, config, request, {
      fetchImpl,
      modelParameters: [{ key: "guidance", wireKey: "guidance_scale", value: 7.5 }],
    });
    expect(sent[0]).toEqual(request);
    expect(sent[1]).toEqual({ ...request, guidance_scale: 7.5 });
  });

  it("撞请求体已有键直接抛错且不发请求", async () => {
    let sentCount = 0;
    const fetchImpl = (async () => {
      sentCount += 1;
      return jsonResponse({});
    }) as typeof fetch;
    await expect(
      runOpenAiImage(
        IMAGE_DEF,
        config,
        { model: "m", prompt: "p" },
        { fetchImpl, modelParameters: [{ key: "x", wireKey: "model", value: "other" }] },
      ),
    ).rejects.toBeInstanceOf(ModelParameterWireError);
    expect(sentCount).toBe(0);
  });
});
