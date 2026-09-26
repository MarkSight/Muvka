/**
 * 四家 vendor 视频的请求体编译与提交/恢复守护。
 *
 * 守护的契约：Seedance/Ark 用带 role 的 `content[]`（给了参考媒体时
 * `omni_reference_task_type` 为 `reference`），Hailuo v1 是扁平 body、H3 走 V2 多模态
 * body，Vidu 按帧数选端点并用 `images[]`，Wan 嵌在 `input`/`parameters` 下；只提供帧槽的
 * 厂商拒收通用参考图；提交层把超时、无回执与 5xx 归为 `submission_unknown` 并保留
 * `requestKey`，已拿到的 remote id 不受持久化观察者失败影响；标 `fixed` 的 baseUrl
 * 输入以 definition 为准。
 * fixture 的 `data:img1`、`https://video.test` 等是占位值，全程不触网。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-018～D-020）
 */
import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  buildHailuoBody,
  buildHailuoV2Body,
  buildSeedanceBody,
  buildViduRequest,
  buildWanBody,
  isVendorVideoTransport,
  runVendorVideoJob,
  submitVendorVideoJob,
  withBlockingCompositionReference,
} from "../vendorVideo.js";

const base = {
  modelName: "m",
  prompt: "a hero turns",
  durationSec: 6,
  resolution: "720p",
  aspect: "16:9",
  generateAudio: true,
};

// H3 落地前线上发出的 body 逐字节快照：字段与顺序都不许变。
const HAILUO_23_BODY_BEFORE_H3 =
  '{"model":"MiniMax-Hailuo-2.3","prompt":"a hero turns","duration":6,"resolution":"720p","prompt_optimizer":true,"aigc_watermark":false,"first_frame_image":"data:img1","last_frame_image":"data:img2"}';
const HAILUO_02_BODY_BEFORE_H3 =
  '{"model":"MiniMax-Hailuo-02","prompt":"a hero turns","duration":6,"resolution":"720p","prompt_optimizer":true,"aigc_watermark":false,"first_frame_image":"data:img1","last_frame_image":"data:img2"}';

describe("vendor video body builders", () => {
  it("Seedance uses a content[] array with first/last frame roles", () => {
    const body = buildSeedanceBody({ ...base, firstFrame: "data:img1", lastFrame: "data:img2" });
    expect(body.ratio).toBe("16:9");
    expect(body.generate_audio).toBe(true);
    const content = body.content as { role?: string; type: string }[];
    expect(content[0]).toMatchObject({ type: "text" });
    expect(content.find((c) => c.role === "first_frame")).toBeTruthy();
    expect(content.find((c) => c.role === "last_frame")).toBeTruthy();
  });

  it("Hailuo sends a flat body with first/last frame images", () => {
    const body = buildHailuoBody({ ...base, firstFrame: "data:img1" });
    expect(body).toMatchObject({
      model: "m",
      prompt: "a hero turns",
      first_frame_image: "data:img1",
    });
    expect(body.last_frame_image).toBeUndefined();
  });

  it("Hailuo H3 sends aspect ratio and nine role-labeled reference images", () => {
    const roles = ["atmosphere", "character identity", "scene", "prop", "style"];
    const references = Array.from({ length: 10 }, (_, index) => ({
      url: `data:ref${index + 1}`,
      role: roles[index % roles.length] ?? "visual reference",
    }));
    const body = buildHailuoBody({
      ...base,
      modelName: "MiniMax-Hailuo-H3",
      aspect: "9:16",
      referenceImages: references,
    });

    expect(body.aspect_ratio).toBe("9:16");
    expect(body.reference_images).toEqual(references.slice(0, 9));
    expect(
      (body.reference_images as { url: string; role: string }[]).every(
        (reference) => reference.url && reference.role,
      ),
    ).toBe(true);
  });

  it("H3 v2 uses multimodal content and does not silently truncate references", () => {
    const references = Array.from({ length: 9 }, (_, index) => ({
      url: `data:h3-${index}`,
      role: index === 0 ? "identity" : "scene",
    }));
    const body = buildHailuoV2Body({
      ...base,
      modelName: "MiniMax-H3",
      resolution: "768P",
      referenceImages: references,
    });
    expect(body).toMatchObject({
      model: "MiniMax-H3",
      duration: 6,
      resolution: "768P",
      ratio: "16:9",
    });
    expect(body.content).toEqual([
      { type: "text", text: "a hero turns" },
      ...references.map((reference) => ({
        type: "image_url",
        image_url: { url: reference.url },
        role: reference.role,
      })),
    ]);
    expect(() =>
      buildHailuoV2Body({
        ...base,
        modelName: "MiniMax-H3",
        referenceImages: [...references, ...references.slice(0, 1)],
      }),
    ).toThrow(/at most 9/);
  });

  it("Ark forwards image/video/audio references in order with explicit roles", () => {
    const body = buildSeedanceBody({
      ...base,
      modelName: "doubao-seedance-2-5-260628",
      mode: "reference",
      referenceImages: [{ url: "img", role: "identity" }],
      referenceVideos: [{ url: "video", role: "motion" }],
      referenceAudios: [{ url: "audio", role: "voice" }],
    });
    expect(body.omni_reference_task_type).toBe("reference");
    expect(body.content).toEqual([
      { type: "text", text: "a hero turns" },
      { type: "image_url", image_url: { url: "img" }, role: "identity" },
      { type: "video_url", video_url: { url: "video" }, role: "motion" },
      { type: "audio_url", audio_url: { url: "audio" }, role: "voice" },
    ]);
  });

  it("counts explicit frame inputs toward Ark's image cap and infers reference mode", () => {
    const images = Array.from({ length: 30 }, (_, index) => ({
      url: `image-${index}`,
      role: "scene",
    }));
    expect(() =>
      buildSeedanceBody({
        ...base,
        modelName: "doubao-seedance-2-5-260628",
        firstFrame: "first",
        referenceImages: images,
      }),
    ).toThrow(/at most 30 images/);
    const reference = buildSeedanceBody({
      ...base,
      modelName: "doubao-seedance-2-5-260628",
      referenceImages: [{ url: "image", role: "scene" }],
    });
    expect(reference.omni_reference_task_type).toBe("reference");
  });

  it("Seedance 2.5 with generateAudio=true and video/audio references produces native audio+video body", () => {
    const body = buildSeedanceBody({
      ...base,
      modelName: "doubao-seedance-2-5-260628",
      mode: "reference",
      generateAudio: true,
      referenceVideos: [
        { url: "video:ref1", role: "motion" },
        { url: "video:ref2", role: "style" },
      ],
      referenceAudios: [{ url: "audio:voice_sample", role: "voice" }],
    });
    // 原生音画输出要求 generate_audio: true
    expect(body.generate_audio).toBe(true);
    // 给了参考媒体时 omni_reference_task_type 应为 "reference"
    expect(body.omni_reference_task_type).toBe("reference");
    const content = body.content as { type: string; role?: string }[];
    // 顺序应是 text、视频、音频
    expect(content[0]).toMatchObject({ type: "text" });
    expect(content.filter((c) => c.type === "video_url")).toHaveLength(2);
    expect(content.filter((c) => c.type === "audio_url")).toHaveLength(1);
    // 音频参考必须带 role
    expect(content.find((c) => c.type === "audio_url")).toHaveProperty("role");
  });

  it("Seedance 2.5 rejects duration over 30 seconds per request", () => {
    expect(() =>
      buildSeedanceBody({
        ...base,
        modelName: "doubao-seedance-2-5-260628",
        durationSec: 45,
      }),
    ).toThrow(/30 seconds/);
  });

  it("D-013 无位图则与接线前逐字段一致: an absent bitmap URL leaves the gradient untouched", () => {
    const existing = [
      { url: "data:ref1", role: "character identity" },
      { url: "data:ref2", role: "scene" },
    ];
    expect(withBlockingCompositionReference(existing)).toEqual(existing);
    expect(withBlockingCompositionReference(existing, null)).toEqual(existing);
    expect(withBlockingCompositionReference(existing, undefined)).toEqual(existing);
    expect(withBlockingCompositionReference([])).toEqual([]);
  });

  it("D-013 有位图则占用一个槽位: a present bitmap URL is appended as one more slot, without mutating the input", () => {
    const existing = [
      { url: "data:ref1", role: "character identity" },
      { url: "data:ref2", role: "scene" },
    ];
    const before = JSON.stringify(existing);
    const result = withBlockingCompositionReference(existing, "data:blocking-layout");
    expect(result).toHaveLength(existing.length + 1);
    expect(result.slice(0, existing.length)).toEqual(existing);
    expect(result[existing.length]).toEqual({
      url: "data:blocking-layout",
      role: "composition_reference",
    });
    expect(JSON.stringify(existing)).toBe(before); // 入参未被改动
  });

  it("preserves the pre-H3 Hailuo 2.3 and 02 bodies byte-for-byte", () => {
    expect(
      JSON.stringify(
        buildHailuoBody({
          ...base,
          modelName: "MiniMax-Hailuo-2.3",
          firstFrame: "data:img1",
          lastFrame: "data:img2",
        }),
      ),
    ).toBe(HAILUO_23_BODY_BEFORE_H3);
    expect(
      JSON.stringify(
        buildHailuoBody({
          ...base,
          modelName: "MiniMax-Hailuo-02",
          firstFrame: "data:img1",
          lastFrame: "data:img2",
        }),
      ),
    ).toBe(HAILUO_02_BODY_BEFORE_H3);
  });

  it("Vidu picks the endpoint by image count and uses an images[] array", () => {
    expect(buildViduRequest({ ...base }).path).toBe("/text2video");
    expect(buildViduRequest({ ...base, firstFrame: "u1" }).path).toBe("/img2video");
    const startEnd = buildViduRequest({ ...base, firstFrame: "u1", lastFrame: "u2" });
    expect(startEnd.path).toBe("/start-end2video");
    expect(startEnd.body.images).toEqual(["u1", "u2"]);
  });

  it("rejects generic references for vendors whose API only has frame slots", () => {
    expect(() =>
      buildViduRequest({ ...base, referenceImages: [{ url: "ref", role: "identity" }] }),
    ).toThrow(/generic references cannot be sent/);
    expect(() => buildWanBody({ ...base, referenceVideos: [{ url: "clip" }] })).toThrow(
      /generic references cannot be sent/,
    );
    expect(() =>
      buildHailuoBody({
        ...base,
        modelName: "MiniMax-Hailuo-2.3",
        referenceImages: [{ url: "ref", role: "identity" }],
      }),
    ).toThrow(/accepts only explicit first\/last frame/);
  });

  it("Wan nests input/parameters and maps single vs first-last frame", () => {
    expect(buildWanBody({ ...base, firstFrame: "u1" }).input).toMatchObject({ img_url: "u1" });
    const fl = buildWanBody({ ...base, firstFrame: "u1", lastFrame: "u2" }).input as Record<
      string,
      unknown
    >;
    expect(fl).toMatchObject({ first_frame_url: "u1", last_frame_url: "u2" });
    expect(buildWanBody({ ...base, firstFrame: "u1" }).parameters).toMatchObject({
      resolution: "720p",
      duration: 6,
    });
  });

  it("recognizes the four vendor transports and the builtin defs declare them", () => {
    for (const t of ["seedance_ark", "minimax_video", "vidu_video", "dashscope_video"]) {
      expect(isVendorVideoTransport(t)).toBe(true);
    }
    expect(isVendorVideoTransport("generic_async_job")).toBe(false);
    const vendorIds = BUILTIN_PROVIDERS.filter((p) => isVendorVideoTransport(p.transport)).map(
      (p) => p.id,
    );
    expect(vendorIds).toEqual(
      expect.arrayContaining(["seedance-volcengine", "hailuo-minimax", "vidu", "wan-dashscope"]),
    );
  });

  it("regression: reports vendor API submission after receiving the remote task id (2026-06-22)", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "vidu");
    if (!def) throw new Error("missing Vidu provider fixture");
    const events: string[] = [];
    const config: ProviderConfig = {
      id: "cfg_vidu",
      providerId: "vidu",
      enabled: true,
      inputValues: { apiKey: "key", baseUrl: "https://api.vidu.cn/ent/v2" },
      enabledModels: ["vidu-q1"],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    };

    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api.vidu.cn/ent/v2/text2video") {
        events.push("submit");
        return Response.json({ task_id: "remote-1" });
      }
      if (url === "https://api.vidu.cn/ent/v2/tasks/remote-1/creations") {
        events.push("poll");
        return Response.json({
          state: "success",
          creations: [{ url: "https://cdn.test/out.mp4" }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(
      runVendorVideoJob("vidu_video", def, config, base, {
        fetchImpl: fetchImpl as typeof fetch,
        pollIntervalMs: 1,
        pollTimeoutMs: 100,
        sleep: async () => {
          events.push("sleep");
        },
        onSubmitted: (jobId) => events.push(`submitted:${jobId}`),
      }),
    ).resolves.toBe("https://cdn.test/out.mp4");

    expect(events).toEqual(["submit", "submitted:remote-1", "sleep", "poll"]);
  });

  it("classifies a transport timeout as submission_unknown and preserves the request key", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "seedance-volcengine");
    if (!def) throw new Error("missing Seedance provider fixture");
    const result = await submitVendorVideoJob(
      "seedance_ark",
      def,
      {
        id: "cfg",
        providerId: def.id,
        enabled: true,
        inputValues: { apiKey: "key", baseUrl: "https://video.test" },
        enabledModels: ["doubao-seedance-2-5-260628"],
        concurrency: null,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      },
      { ...base, modelName: "doubao-seedance-2-5-260628", requestKey: "req-1" },
      {
        fetchImpl: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch,
      },
    );
    expect(result).toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "req-1" }),
    );
  });

  it("keeps a missing receipt and HTTP 5xx recoverable, while retaining an accepted id", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "seedance-volcengine");
    if (!def) throw new Error("missing Seedance provider fixture");
    const config: ProviderConfig = {
      id: "cfg",
      providerId: def.id,
      enabled: true,
      inputValues: { apiKey: "key", baseUrl: "https://video.test" },
      enabledModels: ["doubao-seedance-2-5-260628"],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    };
    const params = { ...base, modelName: "doubao-seedance-2-5-260628", requestKey: "req-recover" };

    const emptyReceipt = await submitVendorVideoJob("seedance_ark", def, config, params, {
      fetchImpl: (async () => Response.json({})) as typeof fetch,
    });
    expect(emptyReceipt).toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "req-recover" }),
    );

    const gatewayFailure = await submitVendorVideoJob("seedance_ark", def, config, params, {
      fetchImpl: (async () => new Response("gateway timeout", { status: 503 })) as typeof fetch,
    });
    expect(gatewayFailure).toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "req-recover" }),
    );

    const observerFailure = await submitVendorVideoJob("seedance_ark", def, config, params, {
      fetchImpl: (async () => Response.json({ id: "ark-accepted" })) as typeof fetch,
      onSubmitted: () => {
        throw new Error("persistence observer failed");
      },
    });
    expect(observerFailure).toEqual({ state: "accepted", jobId: "ark-accepted" });
  });

  it("ignores a stale user baseUrl for a fixed-endpoint provider", async () => {
    // seedance-volcengine 把 baseUrl 输入声明为 `fixed`（官方 Ark 端点），设置页不再渲染
    // 也不提交它。但字段隐藏之前存下的行可能还带着旧 host——比如 Ark Coding Plan 的
    // `/api/coding`（提交时 404），而不是 `/api/v3`。请求必须按 definition 走，不认这个旧值。
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "seedance-volcengine");
    if (!def) throw new Error("missing Seedance provider fixture");
    expect(def.inputs.find((input) => input.key === "baseUrl")?.fixed).toBe(true);

    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(String(url));
      return Response.json({ id: "ark-accepted" });
    }) as unknown as typeof fetch;

    await submitVendorVideoJob(
      "seedance_ark",
      def,
      {
        id: "cfg",
        providerId: def.id,
        enabled: true,
        inputValues: {
          apiKey: "key",
          baseUrl: "https://ark.cn-beijing.volces.com/api/coding",
        },
        enabledModels: ["doubao-seedance-2-5-260628"],
        concurrency: null,
        rateLimitPerMin: null,
        lastTestAt: null,
        lastTestOk: null,
      },
      { ...base, modelName: "doubao-seedance-2-5-260628" },
      { fetchImpl },
    );

    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe("https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks");
    expect(seen[0]).not.toContain("/api/coding");
  });

  it("rejects a known wrong service/model combination before sending", async () => {
    const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "hailuo-minimax");
    if (!def) throw new Error("missing MiniMax provider fixture");
    const fetchImpl = async () => {
      throw new Error("network must not be reached");
    };
    await expect(
      submitVendorVideoJob(
        "minimax_video",
        def,
        {
          id: "cfg",
          providerId: def.id,
          enabled: true,
          inputValues: { apiKey: "key", baseUrl: "https://video.test" },
          enabledModels: ["MiniMax-H3"],
          concurrency: null,
          rateLimitPerMin: null,
          lastTestAt: null,
          lastTestOk: null,
        },
        { ...base, modelName: "doubao-seedance-2-5-260628" },
        { fetchImpl: fetchImpl as typeof fetch },
      ),
    ).rejects.toThrow(/cannot send model/);
  });
});
