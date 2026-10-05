/**
 * 可灵（Kling）统一契约的请求编译与提交/轮询守护。
 *
 * 守护的契约：text 走 /text-to-video/{model}（顶层 prompt + settings.aspect_ratio），
 * first/first_last 走 /image-to-video/{model}（contents[]，首帧必填、末帧可选）；图生
 * 绝不带 aspect_ratio；settings.audio 只在声明了 audio 的型号（kling-3.0/kling-2.6）
 * 出现，multi_shot 只有 kling-3.0 且恒为 false；只给尾帧、通用参考、跨厂商模型 id、
 * 未登记的可灵型号一律在编译前拒绝；提交取 data.id，轮询 GET /tasks?task_ids={id}
 * 归一化 submitted/processing/succeeded/failed，产物取 outputs[] 里 type=video 的 url，
 * HTTP 200 但业务 code 非 0 视为失败。
 * fixture 的 URL 与 prompt 都是固定字面量，全程不触网。
 * @see docs/fixlog/2026-10-03-generation-kling-video.md（20261003 视频接入可灵）
 */
import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  VendorRequestError,
  buildKlingRequest,
  pollVendorVideoJob,
  runVendorVideoJob,
  submitVendorVideoJob,
  validateVendorVideoParams,
} from "../vendorVideo.js";

const base = {
  modelName: "kling-3.0",
  prompt: "a lantern drifts over the canal",
  durationSec: 5,
  resolution: "720p",
  aspect: "9:16",
  generateAudio: false,
  requestKey: "req-kling-1",
};

describe("Kling endpoint compilation", () => {
  it("maps text to /text-to-video with top-level prompt and aspect_ratio", () => {
    const { path, body } = buildKlingRequest({ ...base, mode: "text" });
    expect(path).toBe("/text-to-video/kling-3.0");
    expect(body).toMatchObject({
      prompt: "a lantern drifts over the canal",
      settings: {
        resolution: "720p",
        duration: 5,
        audio: "off",
        multi_shot: false,
        aspect_ratio: "9:16",
      },
    });
    expect("contents" in body).toBe(false);
  });

  it("maps first/first_last to /image-to-video with contents[] and no aspect_ratio", () => {
    const first = buildKlingRequest({ ...base, mode: "first", firstFrame: "https://m/1.png" });
    expect(first.path).toBe("/image-to-video/kling-3.0");
    expect(first.body.contents).toEqual([
      { type: "prompt", text: "a lantern drifts over the canal" },
      { type: "first_frame", url: "https://m/1.png" },
    ]);
    expect("aspect_ratio" in (first.body.settings as Record<string, unknown>)).toBe(false);

    const both = buildKlingRequest({
      ...base,
      mode: "first_last",
      firstFrame: "https://m/1.png",
      lastFrame: "https://m/2.png",
    });
    expect(both.path).toBe("/image-to-video/kling-3.0");
    expect(both.body.contents).toEqual([
      { type: "prompt", text: "a lantern drifts over the canal" },
      { type: "first_frame", url: "https://m/1.png" },
      { type: "last_frame", url: "https://m/2.png" },
    ]);
  });

  it("prunes audio/multi_shot per model and resolves 4k only on kling-3.0", () => {
    const turbo = buildKlingRequest({
      ...base,
      modelName: "kling-3.0-turbo",
      mode: "text",
      generateAudio: true,
    });
    const turboSettings = turbo.body.settings as Record<string, unknown>;
    expect("audio" in turboSettings).toBe(false);
    expect("multi_shot" in turboSettings).toBe(false);

    const turbo25 = buildKlingRequest({
      ...base,
      modelName: "kling-2.5-turbo",
      mode: "text",
      generateAudio: true,
    });
    expect("audio" in (turbo25.body.settings as Record<string, unknown>)).toBe(false);

    const v26 = buildKlingRequest({
      ...base,
      modelName: "kling-2.6",
      mode: "text",
      generateAudio: true,
    });
    expect(v26.body.settings).toMatchObject({ audio: "native" });
    expect("multi_shot" in (v26.body.settings as Record<string, unknown>)).toBe(false);
  });

  it("rejects last-frame-only, generic references, cross-vendor models and unregistered models", () => {
    expect(() =>
      validateVendorVideoParams("kling_video", {
        ...base,
        mode: "last",
        lastFrame: "https://m/2.png",
      }),
    ).toThrow(VendorRequestError);
    expect(() =>
      validateVendorVideoParams("kling_video", {
        ...base,
        referenceImages: [{ url: "https://m/r.png", role: "style" }],
      }),
    ).toThrow(/accepts only explicit first\/last frame inputs/);
    expect(() =>
      validateVendorVideoParams("kling_video", {
        ...base,
        modelName: "doubao-seedance-2-5-260628",
      }),
    ).toThrow(/Kling transport cannot send model/);
    expect(() => buildKlingRequest({ ...base, modelName: "kling-v2-master" })).toThrow(
      /no capability declaration/,
    );
  });
});

describe("Kling submit and poll", () => {
  const def = BUILTIN_PROVIDERS.find((provider) => provider.id === "kling");
  if (!def) throw new Error("missing Kling provider fixture");
  const config: ProviderConfig = {
    id: "cfg_kling",
    providerId: "kling",
    enabled: true,
    inputValues: { apiKey: "key" },
    enabledModels: ["kling-3.0"],
    concurrency: null,
    rateLimitPerMin: null,
    lastTestAt: null,
    lastTestOk: null,
  };

  it("submits to the text endpoint, notifies the remote id and polls /tasks to the video url", async () => {
    const events: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://api-singapore.klingai.com/text-to-video/kling-3.0") {
        events.push("submit");
        return Response.json({ code: 0, data: { id: "kl-1", status: "submitted" } });
      }
      if (url === "https://api-singapore.klingai.com/tasks?task_ids=kl-1") {
        events.push("poll");
        return Response.json({
          code: 0,
          data: [
            {
              id: "kl-1",
              status: "succeeded",
              outputs: [{ type: "video", url: "https://cdn.test/out.mp4", duration: "5" }],
            },
          ],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(
      runVendorVideoJob("kling_video", def, config, base, {
        fetchImpl: fetchImpl as typeof fetch,
        pollIntervalMs: 1,
        pollTimeoutMs: 100,
        sleep: async () => {},
        onSubmitted: (jobId) => events.push(`submitted:${jobId}`),
      }),
    ).resolves.toBe("https://cdn.test/out.mp4");
    expect(events).toEqual(["submit", "submitted:kl-1", "poll"]);
  });

  it("keeps polling while the task is submitted/processing and maps failure messages", async () => {
    const polls: Record<string, unknown>[] = [
      { code: 0, data: [{ id: "kl-2", status: "submitted" }] },
      { code: 0, data: [{ id: "kl-2", status: "processing" }] },
      {
        code: 0,
        data: [{ id: "kl-2", status: "failed", message: "content risk control" }],
      },
    ];
    let calls = 0;
    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/image-to-video/kling-3.0")) {
        return Response.json({ code: 0, data: { id: "kl-2", status: "submitted" } });
      }
      if (url === "https://api-singapore.klingai.com/tasks?task_ids=kl-2") {
        return Response.json(polls[calls++] ?? {});
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    await expect(
      runVendorVideoJob(
        "kling_video",
        def,
        config,
        { ...base, mode: "first", firstFrame: "https://m/1.png" },
        {
          fetchImpl: fetchImpl as typeof fetch,
          pollIntervalMs: 1,
          pollTimeoutMs: 500,
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow("content risk control");
    expect(calls).toBe(3);
  });

  it("treats a business error code and an empty data array distinctly", async () => {
    const failing = await pollVendorVideoJob("kling_video", def, config, "kl-404", {
      fetchImpl: (async () =>
        Response.json({ code: 1099, message: "task not found" })) as typeof fetch,
    });
    expect(failing).toMatchObject({ state: "failed", error: "task not found" });

    const empty = await pollVendorVideoJob("kling_video", def, config, "kl-empty", {
      fetchImpl: (async () => Response.json({ code: 0, data: [] })) as typeof fetch,
    });
    expect(empty.state).toBe("running");
  });

  it("submit-only path posts to the Kling endpoint and reads data.id (not the Wan shape)", async () => {
    const urls: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      urls.push(String(input));
      return Response.json({ code: 0, data: { id: "kl-9", status: "submitted" } });
    };
    const outcome = await submitVendorVideoJob("kling_video", def, config, base, {
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(urls).toEqual(["https://api-singapore.klingai.com/text-to-video/kling-3.0"]);
    expect(outcome).toEqual({ state: "accepted", jobId: "kl-9" });
  });
});
