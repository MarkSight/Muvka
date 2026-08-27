import type { ProviderConfig } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDERS } from "../builtin.js";
import {
  buildHailuoBody,
  buildSeedanceBody,
  buildViduRequest,
  buildWanBody,
  isVendorVideoTransport,
  runVendorVideoJob,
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
    expect(JSON.stringify(existing)).toBe(before); // input untouched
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
      inputValues: { apiKey: "key", baseUrl: "https://video.test" },
      enabledModels: ["vidu-q1"],
      concurrency: null,
      rateLimitPerMin: null,
      lastTestAt: null,
      lastTestOk: null,
    };

    const fetchImpl = async (input: string | URL | Request) => {
      const url = String(input);
      if (url === "https://video.test/text2video") {
        events.push("submit");
        return Response.json({ task_id: "remote-1" });
      }
      if (url === "https://video.test/tasks/remote-1/creations") {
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
});
