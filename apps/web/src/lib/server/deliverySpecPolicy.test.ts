import { describe, expect, it } from "vitest";
import type { DeliveryMediaFacts, DeliveryMediaProbeResult } from "./deliveryMediaProbe";
import { type DeliverySpecProfile, evaluateDeliverySpec } from "./deliverySpecPolicy";

function facts(patch: { audioPresent: boolean }): DeliveryMediaFacts {
  return {
    container: ["mov", "mp4"],
    durationSec: 5,
    bitrateBps: 1000,
    streams: [],
    video: {
      present: true,
      codec: "h264",
      pixelFormat: "yuv420p",
      resolution: { width: 1080, height: 1920 },
      framesPerSecond: 24,
      sampleAspectRatio: { numerator: 1, denominator: 1, value: 1 },
      displayAspectRatio: null,
      rotationDegrees: null,
      bitrateBps: null,
    },
    audio: {
      present: patch.audioPresent,
      codec: patch.audioPresent ? "aac" : null,
      channels: patch.audioPresent ? 2 : null,
      sampleRateHz: patch.audioPresent ? 48_000 : null,
      bitrateBps: null,
      loudness: { integratedLufs: null, truePeak: null },
    },
    subtitles: { present: false, count: 0, codecs: [] },
  };
}

const available = (audioPresent: boolean): DeliveryMediaProbeResult => ({
  status: "available",
  facts: facts({ audioPresent }),
  cached: false,
});

const profile: DeliverySpecProfile = {
  id: "track-master-portrait",
  version: "track-master-v1",
  video: { required: true, codecs: ["h264"] },
  audio: { forbidden: true },
};

describe("audio.forbidden（B-502-audio-present）", () => {
  it("轨成片误带音轨：audio.absent 为 fail，整体 fail", () => {
    const result = evaluateDeliverySpec({ profile, probe: available(true) });
    const check = result.checks.find((c) => c.id === "audio.absent");
    expect(check).toMatchObject({
      status: "fail",
      ruleSource: "profile.audio.forbidden",
      expected: { absent: true },
      actual: { present: true },
    });
    expect(result.status).toBe("fail");
  });

  it("没有音轨：audio.absent 为 pass，且不产生 audio.presence", () => {
    const result = evaluateDeliverySpec({ profile, probe: available(false) });
    expect(result.checks.find((c) => c.id === "audio.absent")?.status).toBe("pass");
    expect(result.checks.some((c) => c.id === "audio.presence")).toBe(false);
    expect(result.status).toBe("pass");
  });

  it("探测不可用时仍是 unchecked，不会被当成「没有音轨」而通过", () => {
    const result = evaluateDeliverySpec({
      profile,
      probe: {
        status: "unavailable",
        error: { code: "media_unavailable", classification: "unavailable" },
        cached: false,
      },
    });
    expect(result.status).toBe("unchecked");
    expect(result.checks.some((c) => c.id === "audio.absent")).toBe(false);
  });

  it("未声明 forbidden 的档位不产生 audio.absent", () => {
    const result = evaluateDeliverySpec({
      profile: { ...profile, audio: { required: true } },
      probe: available(true),
    });
    expect(result.checks.some((c) => c.id === "audio.absent")).toBe(false);
  });
});
