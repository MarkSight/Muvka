import { describe, expect, it } from "vitest";
import { SEEDANCE_2_5_MODEL } from "../productionProfiles.js";
import {
  buildSeedanceBody,
  classifySeedanceError,
  validateVendorVideoParams,
} from "../vendorVideo.js";

const base = {
  modelName: SEEDANCE_2_5_MODEL,
  prompt: "rain tapping on a tin roof in a neon alley",
  durationSec: 10,
  resolution: "720p",
  aspect: "16:9",
  generateAudio: true,
  requestKey: "req-sd-1",
};

describe("Seedance multimodal compilation (T018, D-020)", () => {
  it("compiles every standard input role into ordered content[]", () => {
    const body = buildSeedanceBody({
      ...base,
      mode: "reference",
      referenceImages: [{ url: "https://m/a.png", role: "subject" }],
      referenceVideos: [{ url: "https://m/clip.mp4" }],
      referenceAudios: [{ url: "https://m/voice.wav" }],
    });
    const types = (body.content as { type: string }[]).map((entry) => entry.type);
    expect(types).toEqual(["text", "image_url", "video_url", "audio_url"]);
    expect(body.omni_reference_task_type).toBe("reference");
    expect(body.generate_audio).toBe(true);
  });

  it("compiles first/last frame roles for frame modes", () => {
    const body = buildSeedanceBody({
      ...base,
      mode: "first_last",
      firstFrame: "https://m/first.png",
      lastFrame: "https://m/last.png",
    });
    const types = (body.content as { type: string }[]).map((entry) => entry.type);
    expect(types).toEqual(["text", "image_url", "image_url"]);
  });

  it("emits return_last_frame only when the capability decision set it", () => {
    const without = buildSeedanceBody({ ...base, mode: "text" });
    expect("return_last_frame" in without).toBe(false);
    const withLast = buildSeedanceBody({ ...base, mode: "text", returnLastFrame: true });
    expect(withLast.return_last_frame).toBe(true);
  });

  it("keeps edit/extend source video distinct from reference videos", () => {
    const body = buildSeedanceBody({
      ...base,
      mode: "extend",
      sourceVideo: "https://m/source.mp4",
      referenceVideos: [{ url: "https://m/style.mp4" }],
      durationSec: -1,
    });
    expect(body.source_video).toEqual({ url: "https://m/source.mp4" });
    expect(body.omni_reference_task_type).toBe("extend");
    expect(body.duration).toBe(-1);
  });

  it("accepts provider-issued asset:// refs only behind the trust gate", () => {
    const params = {
      ...base,
      mode: "reference" as const,
      referenceImages: [{ url: "asset://vault/img-1.png", role: "subject" }],
    };
    expect(() => validateVendorVideoParams("seedance_ark", params)).toThrow(
      /asset:\/\/ references are only accepted/,
    );
    expect(() =>
      validateVendorVideoParams("seedance_ark", { ...params, allowProviderAssetRefs: true }),
    ).not.toThrow();
    const body = buildSeedanceBody({ ...params, allowProviderAssetRefs: true });
    expect((body.content as { image_url?: { url: string } }[])[1]?.image_url?.url).toBe(
      "asset://vault/img-1.png",
    );
  });

  it("classifies real-person compliance rejections as a distinct error family", () => {
    expect(classifySeedanceError("request rejected: real person portrait policy violation")).toBe(
      "content_compliance_rejected",
    );
    expect(classifySeedanceError("content detected as sensitive by moderation")).toBe(
      "content_compliance_rejected",
    );
    expect(classifySeedanceError("internal timeout")).toBeUndefined();
  });
});
