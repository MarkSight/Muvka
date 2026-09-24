import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  MINIMAX_GENERATION_PROFILES,
  SEEDANCE_GENERATION_PROFILES,
  VIDU_Q3_GENERATION_PROFILES,
} from "../productionProfiles.js";
import { resolveGenerationProfile } from "../profileResolver.js";
import {
  buildHailuoV2Body,
  buildSeedanceBody,
  buildViduRequest,
  classifySeedanceError,
  pollVendorVideoJob,
  submitVendorVideoJob,
  validateVendorVideoParams,
} from "../vendorVideo.js";
import {
  H3_MODEL,
  HAILUO_PROVIDER_ID,
  MEDIA_REFS,
  SEEDANCE_2_0_MODEL,
  SEEDANCE_2_5_MODEL,
  SEEDANCE_PROVIDER_ID,
  VIDU_PROVIDER_ID,
  allConnectedAvailability,
  connected,
  fl2vaRef2vaMixedInputs,
  goldenHailuoV2ReferenceBody,
  goldenHailuoV2TextBody,
  goldenSeedanceReferenceBody,
  goldenViduReferenceBody,
  goldenViduTextBody,
  hailuoParams,
  ref2vaInputs,
  seedanceParams,
  unavailable,
  videoRecipe,
  viduEndpointGolden,
  viduParams,
} from "./fixtures/generationContracts.js";

/*
 * T-E07-F02-041 三 provider contract 与恢复统一矩阵（D-018/D-019/D-020/D-021/D-025）。
 *
 * 每个矩阵行至少一正一反断言：同一 fixture 下只改被测维度，合法与非法互为镜像。
 * 全部走注入的 fake fetchImpl（不触网、不访问付费端点）；golden body 逐字段对齐
 * fixtures/generationContracts.ts 的工厂。
 */

function providerDef(id: string) {
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === id);
  if (!def) throw new Error(`missing ${id} provider fixture`);
  return def;
}

function providerConfig(id: string, baseUrl: string): ProviderConfig {
  return {
    id: `cfg-${id}`,
    providerId: id,
    enabled: true,
    inputValues: { apiKey: "test-key", baseUrl },
    enabledModels: [],
    concurrency: null,
    rateLimitPerMin: null,
    lastTestAt: null,
    lastTestOk: null,
  };
}

const HAILUO_DEF = providerDef(HAILUO_PROVIDER_ID);
const VIDU_DEF = providerDef(VIDU_PROVIDER_ID);
const SEEDANCE_DEF = providerDef(SEEDANCE_PROVIDER_ID);
// The stored baseUrls below are stale user values from before the official
// endpoint fields became fixed/hidden: providerBaseUrl must ignore them and
// target the definition-owned hosts (api.minimaxi.com / api.vidu.cn / ark.cn-
// beijing.volces.com) — every URL expectation below pins that rule.
const HAILUO_CONFIG = providerConfig(HAILUO_PROVIDER_ID, "https://video.test");
const VIDU_CONFIG = providerConfig(VIDU_PROVIDER_ID, "https://vidu.test/ent/v2");
const SEEDANCE_CONFIG = providerConfig(SEEDANCE_PROVIDER_ID, "https://ark.test/api/v3");

interface RecordedCall {
  method: string;
  url: string;
  auth: string;
  body?: unknown;
}

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function fakeFetch(
  routes: (call: { method: string; url: string }, init: RequestInit | undefined) => Response,
  calls: RecordedCall[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = requestUrl(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      method,
      url,
      auth: String(headers.Authorization ?? headers.authorization ?? ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return routes({ method, url }, init);
  }) as typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function conflictCodes(resolution: { ok: false; conflicts: { conflicts: { code: string }[] }[] }) {
  return resolution.conflicts.flatMap((entry) => entry.conflicts.map((conflict) => conflict.code));
}

// ---------------------------------------------------------------------------
// MiniMax H3（D-018）
// ---------------------------------------------------------------------------

describe("矩阵 MiniMax H3 V2（D-018）", () => {
  it("text 768P/4s 合法且 resolver 选 H3；同 fixture 反例 silent 被能力冲突拒绝", () => {
    const legal = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 4, resolution: "768P" }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(legal.ok).toBe(true);
    if (legal.ok) expect(legal.chosen.profile.modelName).toBe(H3_MODEL);

    // 反例：H3 输出音频恒开，官方 V2 无音频开关 → silent 恒为能力冲突。
    const illegal = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 4, resolution: "768P", audioIntent: "silent" }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(illegal.ok).toBe(false);
    if (!illegal.ok) {
      expect(illegal.conflicts).toHaveLength(MINIMAX_GENERATION_PROFILES.length);
      expect(conflictCodes(illegal)).toEqual(expect.arrayContaining(["audio_output_unsupported"]));
    }
  });

  it("golden body：text 4s 的 V2 body 逐字段对齐且永不含 generate_audio", () => {
    const body = buildHailuoV2Body(hailuoParams({ durationSec: 4 }));
    expect(body).toEqual(goldenHailuoV2TextBody());
    expect("generate_audio" in body).toBe(false);
    expect((body.content as unknown[]).map((entry) => (entry as { type: string }).type)).toEqual([
      "text",
    ]);
  });

  it("FL2VA+Ref2VA 混合被 resolver 与传输层双重拒绝；纯 FL2VA 合法", () => {
    const mixed = resolveGenerationProfile({
      recipe: videoRecipe({ inputs: fl2vaRef2vaMixedInputs() }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) {
      expect(conflictCodes(mixed)).toEqual(
        expect.arrayContaining(["input_role_unsupported", "mixed_input_limit_exceeded"]),
      );
    }
    // 传输层守卫：帧输入与参考媒体互斥。
    expect(() =>
      validateVendorVideoParams(
        "minimax_video",
        hailuoParams({
          firstFrame: MEDIA_REFS.firstFrame,
          lastFrame: MEDIA_REFS.lastFrame,
          referenceImages: [{ url: MEDIA_REFS.subjectImage, role: "subject" }],
        }),
      ),
    ).toThrow(/cannot be combined/);
    // 正例：纯 first_last 合法。
    expect(() =>
      validateVendorVideoParams(
        "minimax_video",
        hailuoParams({
          firstFrame: MEDIA_REFS.firstFrame,
          lastFrame: MEDIA_REFS.lastFrame,
        }),
      ),
    ).not.toThrow();
  });

  it("Ref2VA 混合参考 12 个为合法边界、13 个越 mixed 上限；传输层同界", () => {
    const atLimit = resolveGenerationProfile({
      recipe: videoRecipe({ inputs: ref2vaInputs(9, 3, 0) }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(atLimit.ok).toBe(true);
    if (atLimit.ok) expect(atLimit.chosen.profile.modelName).toBe(H3_MODEL);

    const overLimit = resolveGenerationProfile({
      recipe: videoRecipe({ inputs: ref2vaInputs(9, 3, 1) }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) expect(conflictCodes(overLimit)).toContain("mixed_input_limit_exceeded");

    // 传输层镜像：12 参考通过（content = text + 12），13 参考抛 reference_limit。
    const wireBody = buildHailuoV2Body(
      hailuoParams({
        durationSec: 8,
        referenceImages: Array.from({ length: 9 }, (_, index) => ({
          url: `https://media.test/r${index}.png`,
          role: "subject",
        })),
        referenceVideos: Array.from({ length: 3 }, (_, index) => ({
          url: `https://media.test/v${index}.mp4`,
        })),
      }),
    );
    expect(wireBody.content).toHaveLength(13);
    expect(() =>
      buildHailuoV2Body(
        hailuoParams({
          durationSec: 8,
          referenceImages: Array.from({ length: 9 }, (_, index) => ({
            url: `https://media.test/r${index}.png`,
            role: "subject",
          })),
          referenceVideos: Array.from({ length: 3 }, (_, index) => ({
            url: `https://media.test/v${index}.mp4`,
          })),
          referenceAudios: [{ url: MEDIA_REFS.voiceAudio }],
        }),
      ),
    ).toThrow(/at most 12 mixed references/);
    // 单角色上限镜像：10 张图同样拒绝。
    expect(() =>
      buildHailuoV2Body(
        hailuoParams({
          durationSec: 8,
          referenceImages: Array.from({ length: 10 }, (_, index) => ({
            url: `https://media.test/r${index}.png`,
            role: "subject",
          })),
        }),
      ),
    ).toThrow(/at most 9 image/);
  });

  it("Ref2VA golden body：content[] 顺序 text→image_url→video_url→audio_url", () => {
    const body = buildHailuoV2Body(
      hailuoParams({
        durationSec: 8,
        referenceImages: [
          { url: MEDIA_REFS.subjectImage, role: "subject" },
          { url: MEDIA_REFS.styleImage, role: "style" },
        ],
        referenceVideos: [{ url: MEDIA_REFS.motionVideo, role: "motion" }],
        referenceAudios: [{ url: MEDIA_REFS.voiceAudio, role: "dialogue" }],
      }),
    );
    expect(body).toEqual(goldenHailuoV2ReferenceBody());
    expect("generate_audio" in body).toBe(false);
  });

  it("V2 path query：成功/失败/受理未知三分支，全程无 /v1/files/retrieve", async () => {
    // 正例：submit 受理 → path-based V2 query 读 task.content.url，native audio 恒真。
    const successCalls: RecordedCall[] = [];
    const submitBody = goldenHailuoV2TextBody();
    const successFetch = fakeFetch(({ method, url }) => {
      if (method === "POST" && url === "https://api.minimaxi.com/v2/video_generation") {
        return json({ task_id: "task-h3-1", base_resp: { status_code: 0, status_msg: "success" } });
      }
      if (
        method === "GET" &&
        url === "https://api.minimaxi.com/v2/query/video_generation/task-h3-1"
      ) {
        return json({
          task: {
            task_id: "task-h3-1",
            status: "Success",
            content: { url: "https://cdn.test/h3.mp4" },
          },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }, successCalls);
    const submitted = await submitVendorVideoJob(
      "minimax_video",
      HAILUO_DEF,
      HAILUO_CONFIG,
      hailuoParams({ durationSec: 4 }),
      { fetchImpl: successFetch },
    );
    expect(submitted).toEqual({ state: "accepted", jobId: "task-h3-1" });
    const polled = await pollVendorVideoJob(
      "minimax_video",
      HAILUO_DEF,
      HAILUO_CONFIG,
      "task-h3-1",
      { fetchImpl: successFetch, modelName: H3_MODEL },
    );
    expect(polled.state).toBe("succeeded");
    expect(polled.resultUrl).toBe("https://cdn.test/h3.mp4");
    expect(polled.hasNativeAudio).toBe(true);
    // golden submit body 原样上线；查询走 path-based 端点；V1 file 流从未出现。
    expect(successCalls[0]?.body).toEqual(submitBody);
    expect(successCalls[1]?.url).toBe(
      "https://api.minimaxi.com/v2/query/video_generation/task-h3-1",
    );
    expect(successCalls[1]?.auth).toBe("Bearer test-key");
    expect(successCalls.some((call) => call.url.includes("/v1/files/retrieve"))).toBe(false);

    // 反例 1：query 返回 Fail → failed（不猜原因）。
    const failCalls: RecordedCall[] = [];
    const polledFail = await pollVendorVideoJob(
      "minimax_video",
      HAILUO_DEF,
      HAILUO_CONFIG,
      "task-h3-fail",
      {
        fetchImpl: fakeFetch(({ method, url }) => {
          if (method === "GET" && url.endsWith("/v2/query/video_generation/task-h3-fail")) {
            return json({ task: { task_id: "task-h3-fail", status: "Fail", content: null } });
          }
          throw new Error(`unexpected fetch: ${url}`);
        }, failCalls),
        modelName: H3_MODEL,
      },
    );
    expect(polledFail.state).toBe("failed");

    // 反例 2：传输层故障 → 受理未知（requestKey 保留，禁止盲目重提）。
    const unknown = await submitVendorVideoJob(
      "minimax_video",
      HAILUO_DEF,
      HAILUO_CONFIG,
      hailuoParams({ durationSec: 4 }),
      {
        fetchImpl: fakeFetch(() => {
          throw new TypeError("fetch failed");
        }),
      },
    );
    expect(unknown).toEqual(
      expect.objectContaining({ state: "submission_unknown", requestKey: "req-h3-matrix" }),
    );
    // 反例 3：2xx 无回执同样是受理未知。
    const noReceipt = await submitVendorVideoJob(
      "minimax_video",
      HAILUO_DEF,
      HAILUO_CONFIG,
      hailuoParams({ durationSec: 4 }),
      {
        fetchImpl: fakeFetch(({ method, url }) => {
          if (method === "POST" && url === "https://api.minimaxi.com/v2/video_generation") {
            return json({ base_resp: { status_code: 0 } });
          }
          throw new Error(`unexpected fetch: ${url}`);
        }),
      },
    );
    expect(noReceipt).toEqual(expect.objectContaining({ state: "submission_unknown" }));
    // 反例 4：provider 显式拒绝（base_resp≠0）→ failed，不是 unknown。
    const rejected = await submitVendorVideoJob(
      "minimax_video",
      HAILUO_DEF,
      HAILUO_CONFIG,
      hailuoParams({ durationSec: 4 }),
      {
        fetchImpl: fakeFetch(({ method, url }) => {
          if (method === "POST" && url === "https://api.minimaxi.com/v2/video_generation") {
            return json({ base_resp: { status_code: 1004, status_msg: "invalid params" } });
          }
          throw new Error(`unexpected fetch: ${url}`);
        }),
      },
    );
    expect(rejected).toEqual(
      expect.objectContaining({ state: "failed", code: "provider_rejected" }),
    );
  });
});

// ---------------------------------------------------------------------------
// Vidu Q3（D-019）
// ---------------------------------------------------------------------------

describe("矩阵 Vidu Q3（D-019）", () => {
  it("四端点 mode→path golden；text 端点 body 逐字段对齐", () => {
    for (const expected of viduEndpointGolden()) {
      const request = buildViduRequest(
        viduParams({
          mode: expected.mode as Parameters<typeof buildViduRequest>[0]["mode"],
          firstFrame: expected.extra.includes("images") ? MEDIA_REFS.firstFrame : undefined,
          lastFrame: expected.mode === "first_last" ? MEDIA_REFS.lastFrame : undefined,
          referenceImages: expected.extra.includes("references")
            ? [
                { url: MEDIA_REFS.subjectImage, role: "identity" },
                { url: MEDIA_REFS.styleImage, role: "style" },
              ]
            : undefined,
        }),
      );
      expect(request.path).toBe(expected.path);
      if (expected.mode === "text") expect(request.body).toEqual(goldenViduTextBody());
    }
    // 反例：legacy 推断不得顶替显式 mode（text 显式声明时帧输入改走 img2video 之外
    // 的非法组合由校验拒绝，这里验证显式 mode 恒定胜出）。
    expect(buildViduRequest(viduParams({ mode: "text" })).path).toBe("/text2video");
  });

  it("audio/audio_type/off_peak 显式直通，缺省绝不出现；直通字段落在 golden body 之上", () => {
    const plain = buildViduRequest(viduParams({ mode: "text" })).body;
    expect("audio" in plain).toBe(false);
    expect("audio_type" in plain).toBe(false);
    expect("off_peak" in plain).toBe(false);

    const full = buildViduRequest(
      viduParams({
        mode: "text",
        generateAudio: true,
        audioType: "dialogue",
        offPeak: true,
        seed: 42,
      }),
    ).body;
    expect(full).toEqual({
      ...goldenViduTextBody(),
      seed: 42,
      audio: true,
      audio_type: "dialogue",
      off_peak: true,
    });
    // generateAudio=false 时即使给了 audioType 也不得泄漏 audio_type。
    const muted = buildViduRequest(viduParams({ mode: "text", audioType: "dialogue" })).body;
    expect("audio_type" in muted).toBe(false);
  });

  it("reference 空集拒绝、非空集合走 golden body；帧+参考互斥仍成立", () => {
    expect(() =>
      validateVendorVideoParams("vidu_video", viduParams({ mode: "reference" })),
    ).toThrow(/requires at least one reference image/);
    const request = buildViduRequest(
      viduParams({
        mode: "reference",
        referenceImages: [
          { url: MEDIA_REFS.subjectImage, role: "identity" },
          { url: MEDIA_REFS.styleImage, role: "style" },
        ],
      }),
    );
    expect(request.body).toEqual(goldenViduReferenceBody());
    expect("images" in request.body).toBe(false);
    expect(() =>
      validateVendorVideoParams(
        "vidu_video",
        viduParams({
          mode: "reference",
          firstFrame: MEDIA_REFS.firstFrame,
          referenceImages: [{ url: MEDIA_REFS.subjectImage, role: "identity" }],
        }),
      ),
    ).toThrow(/cannot combine/);
  });

  it("poll creations：success 读 creations[0].url、failed 映射失败，Token 认证头随行", async () => {
    const calls: RecordedCall[] = [];
    const succeeded = await pollVendorVideoJob("vidu_video", VIDU_DEF, VIDU_CONFIG, "task-v-1", {
      fetchImpl: fakeFetch(({ method, url }) => {
        if (method === "GET" && url === "https://api.vidu.cn/ent/v2/tasks/task-v-1/creations") {
          return json({ state: "success", creations: [{ url: "https://cdn.test/vidu.mp4" }] });
        }
        throw new Error(`unexpected fetch: ${method} ${url}`);
      }, calls),
    });
    expect(succeeded).toEqual({ state: "succeeded", resultUrl: "https://cdn.test/vidu.mp4" });
    expect(calls[0]?.auth).toBe("Token test-key");

    const failed = await pollVendorVideoJob("vidu_video", VIDU_DEF, VIDU_CONFIG, "task-v-2", {
      fetchImpl: fakeFetch(({ method, url }) => {
        if (method === "GET" && url.endsWith("/tasks/task-v-2/creations")) {
          return json({ state: "failed", err_msg: "internal" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    });
    expect(failed.state).toBe("failed");
    // 中间态不得猜成终态。
    const running = await pollVendorVideoJob("vidu_video", VIDU_DEF, VIDU_CONFIG, "task-v-3", {
      fetchImpl: fakeFetch(() => json({ state: "processing", creations: [] })),
    });
    expect(running.state).toBe("running");
  });
});

// ---------------------------------------------------------------------------
// Seedance 2.0/2.5（D-020）
// ---------------------------------------------------------------------------

describe("矩阵 Seedance 2.0/2.5（D-020）", () => {
  it("时长边界：2.0 在 15s/16s 分界、2.5 在 30s/31s 分界；16s 落到 2.5、31s 全拒", () => {
    const at20 = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 15, resolution: "720p", audioIntent: "silent" }),
      profiles: SEEDANCE_GENERATION_PROFILES,
      availability: [connected(SEEDANCE_PROVIDER_ID)],
    });
    expect(at20.ok).toBe(true);
    if (at20.ok) expect(at20.chosen.profile.modelName).toBe(SEEDANCE_2_0_MODEL);

    const past20 = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 16, resolution: "720p", audioIntent: "silent" }),
      profiles: SEEDANCE_GENERATION_PROFILES,
      availability: [connected(SEEDANCE_PROVIDER_ID)],
    });
    expect(past20.ok).toBe(true);
    if (past20.ok) {
      expect(past20.chosen.profile.modelName).toBe(SEEDANCE_2_5_MODEL);
      // 2.0 在 16s 处被能力硬过滤拒绝，任务落到 2.5。
      const capabilityRejected = past20.trace.filter(
        (entry) => entry.stage === "capability" && entry.outcome === "rejected",
      );
      expect(capabilityRejected).toHaveLength(1);
      expect(JSON.stringify(capabilityRejected)).toContain("duration_unsupported");
    }

    const at25 = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 30, resolution: "720p", audioIntent: "silent" }),
      profiles: SEEDANCE_GENERATION_PROFILES,
      availability: [connected(SEEDANCE_PROVIDER_ID)],
    });
    expect(at25.ok).toBe(true);
    if (at25.ok) expect(at25.chosen.profile.modelName).toBe(SEEDANCE_2_5_MODEL);

    const past25 = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 31, resolution: "720p", audioIntent: "silent" }),
      profiles: SEEDANCE_GENERATION_PROFILES,
      availability: [connected(SEEDANCE_PROVIDER_ID)],
    });
    expect(past25.ok).toBe(false);
    if (!past25.ok) {
      expect(past25.conflicts).toHaveLength(SEEDANCE_GENERATION_PROFILES.length);
      expect(conflictCodes(past25).every((code) => code === "duration_unsupported")).toBe(true);
    }

    // 传输层镜像：>30s 在 compile 前拒绝，30s 落 body.duration。
    expect(() => buildSeedanceBody(seedanceParams({ durationSec: 31 }))).toThrow(
      /maximum duration is 30 seconds/,
    );
    expect(buildSeedanceBody(seedanceParams({ durationSec: 30 })).duration).toBe(30);
  });

  it("reference 合法组合 golden body：omni_reference_task_type + 三种 role 顺序", () => {
    const body = buildSeedanceBody(
      seedanceParams({
        mode: "reference",
        referenceImages: [{ url: MEDIA_REFS.subjectImage, role: "subject" }],
        referenceVideos: [{ url: MEDIA_REFS.motionVideo, role: "motion" }],
        referenceAudios: [{ url: MEDIA_REFS.voiceAudio, role: "dialogue" }],
      }),
    );
    expect(body).toEqual(goldenSeedanceReferenceBody());
    // 反例：reference mode 混入首帧仍被拒绝。
    expect(() =>
      validateVendorVideoParams(
        "seedance_ark",
        seedanceParams({
          mode: "reference",
          firstFrame: MEDIA_REFS.firstFrame,
          referenceImages: [{ url: MEDIA_REFS.subjectImage, role: "subject" }],
        }),
      ),
    ).toThrow(/cannot combine/);
  });

  it("asset:// 信任门：无门拒绝、有门放行并原样上线", () => {
    const params = seedanceParams({
      mode: "reference",
      referenceImages: [{ url: "asset://vault/img-1.png", role: "subject" }],
    });
    expect(() => validateVendorVideoParams("seedance_ark", params)).toThrow(
      /asset:\/\/ references are only accepted/,
    );
    expect(() =>
      validateVendorVideoParams("seedance_ark", { ...params, allowProviderAssetRefs: true }),
    ).not.toThrow();
    const body = buildSeedanceBody({ ...params, allowProviderAssetRefs: true });
    expect((body.content as Array<{ image_url?: { url: string } }>)[1]?.image_url?.url).toBe(
      "asset://vault/img-1.png",
    );
  });

  it("真人合规错误归入 content_compliance_rejected；普通失败不归类", async () => {
    expect(classifySeedanceError("request rejected: real person portrait policy violation")).toBe(
      "content_compliance_rejected",
    );
    expect(classifySeedanceError("internal timeout")).toBeUndefined();

    const polled = await pollVendorVideoJob(
      "seedance_ark",
      SEEDANCE_DEF,
      SEEDANCE_CONFIG,
      "task-sd-1",
      {
        fetchImpl: fakeFetch(({ method, url }) => {
          if (
            method === "GET" &&
            url === "https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/task-sd-1"
          ) {
            return json({
              status: "failed",
              error: { code: "OutputVideoOpenError", message: "real person portrait not allowed" },
            });
          }
          throw new Error(`unexpected fetch: ${url}`);
        }),
      },
    );
    expect(polled.state).toBe("failed");
    expect(polled.error).toBe("real person portrait not allowed");
    expect(polled.errorCode).toBe("content_compliance_rejected");
  });

  it("return_last_frame 与 native audio 只在任务声明/回执出现时出现", async () => {
    const without = buildSeedanceBody(seedanceParams({ mode: "text" }));
    expect("return_last_frame" in without).toBe(false);
    const withFlag = buildSeedanceBody(seedanceParams({ mode: "text", returnLastFrame: true }));
    expect(withFlag.return_last_frame).toBe(true);

    const polled = await pollVendorVideoJob(
      "seedance_ark",
      SEEDANCE_DEF,
      SEEDANCE_CONFIG,
      "task-sd-2",
      {
        fetchImpl: fakeFetch(({ method, url }) => {
          if (method === "GET" && url.endsWith("/contents/generations/tasks/task-sd-2")) {
            return json({
              status: "succeeded",
              content: {
                video_url: "https://cdn.test/sd.mp4",
                last_frame_url: "https://cdn.test/sd-last.png",
                generate_audio: true,
              },
            });
          }
          throw new Error(`unexpected fetch: ${url}`);
        }),
      },
    );
    expect(polled.state).toBe("succeeded");
    expect(polled.resultUrl).toBe("https://cdn.test/sd.mp4");
    expect(polled.lastFrameUrl).toBe("https://cdn.test/sd-last.png");
    expect(polled.hasNativeAudio).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// resolver（D-021/D-025）：确定性、硬过滤、pin 失效
// ---------------------------------------------------------------------------

describe("矩阵 resolver（D-021）", () => {
  it("固定 fixture 下 resolveGenerationProfile 确定性：同输入两次同输出且 H3 优先", () => {
    const input = {
      recipe: videoRecipe({ durationSec: 8, resolution: "768P" }),
      profiles: [...MINIMAX_GENERATION_PROFILES],
      availability: allConnectedAvailability(),
    };
    const first = resolveGenerationProfile(input);
    const second = resolveGenerationProfile(input);
    expect(second).toEqual(first);
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.chosen.profile.modelName).toBe(H3_MODEL);
      // -Max 是显式升级，绝不自动替代 base H3。
      expect(first.chosen.profile.modelName).not.toBe("MiniMax-H3-Max");
      expect(JSON.stringify(first.trace)).toContain("minimax_h3_video_preference");
    }
  });

  it("H3 优先不越硬过滤：hailuo-minimax unavailable 时不选 H3，也不静默替换成 768P 不可服务的 profile", () => {
    const blocked = resolveGenerationProfile({
      recipe: videoRecipe({ durationSec: 8, resolution: "768P" }),
      profiles: [
        ...MINIMAX_GENERATION_PROFILES,
        ...SEEDANCE_GENERATION_PROFILES,
        ...VIDU_Q3_GENERATION_PROFILES,
      ],
      availability: [
        unavailable(HAILUO_PROVIDER_ID),
        connected(SEEDANCE_PROVIDER_ID),
        connected(VIDU_PROVIDER_ID),
      ],
    });
    // 768P 只有 MiniMax 家族声明：硬过滤之下没有"降级替换"，结果是显式失败。
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      const hailuoTrace = blocked.trace.filter((entry) =>
        entry.profileRef.includes(HAILUO_PROVIDER_ID),
      );
      expect(hailuoTrace).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "availability",
            outcome: "rejected",
            reasons: ["provider_unavailable"],
          }),
        ]),
      );
      expect(JSON.stringify(blocked.trace)).not.toContain('"outcome":"selected"');
    }
  });

  it("pin 失效返回冲突：pin 到无 reference 能力的 H3-Max → ok:false + pin rejected trace；pin H3 正常", () => {
    const brokenPin = resolveGenerationProfile({
      recipe: videoRecipe({
        inputs: ref2vaInputs(1, 0, 0),
        pinnedProviderId: HAILUO_PROVIDER_ID,
        pinnedModelName: "MiniMax-H3-Max",
      }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(brokenPin.ok).toBe(false);
    if (!brokenPin.ok) {
      expect(conflictCodes(brokenPin)).toContain("mode_unsupported");
      expect(brokenPin.trace).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            stage: "pin",
            outcome: "rejected",
            reasons: ["not_user_pinned_profile"],
          }),
        ]),
      );
    }

    const workingPin = resolveGenerationProfile({
      recipe: videoRecipe({
        inputs: ref2vaInputs(1, 0, 0),
        pinnedProviderId: HAILUO_PROVIDER_ID,
        pinnedModelName: H3_MODEL,
      }),
      profiles: MINIMAX_GENERATION_PROFILES,
      availability: [connected(HAILUO_PROVIDER_ID)],
    });
    expect(workingPin.ok).toBe(true);
    if (workingPin.ok) expect(workingPin.chosen.profile.modelName).toBe(H3_MODEL);
  });
});
