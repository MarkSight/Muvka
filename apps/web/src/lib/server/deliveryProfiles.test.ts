import { describe, expect, it } from "vitest";
import {
  DELIVERY_PROFILES,
  TRACK_MASTER_POLICY_VERSION,
  deliveryProfileForAspect,
  trackMasterSpecForAspect,
} from "./deliveryProfiles";

describe("HD 档 v2（D-512）", () => {
  it("两个 HD 档版本升到 2，档 id 与 spec 版本一致", () => {
    for (const profile of Object.values(DELIVERY_PROFILES)) {
      expect(profile.version).toBe("2");
      expect(profile.spec.version).toBe("2");
    }
  });

  it("HD 档增加集成响度 −15～−13 LUFS、真峰值 ≤ −1.0 dBTP、24 ± 0.01 fps", () => {
    for (const profile of Object.values(DELIVERY_PROFILES)) {
      expect(profile.spec.audio).toMatchObject({
        integratedLufs: { min: -15, max: -13 },
        truePeak: { max: -1 },
      });
      expect(profile.spec.video?.framesPerSecond).toEqual({ value: 24, tolerance: 0.01 });
    }
  });

  it("U-3：HD 档仍要求字幕流存在并校验 cue，不放宽", () => {
    for (const profile of Object.values(DELIVERY_PROFILES)) {
      expect(profile.spec.subtitles).toEqual({ required: true, validateCues: true });
    }
  });

  it("画框与既有约束保持不变", () => {
    expect(deliveryProfileForAspect("9:16")?.resolution).toEqual({ width: 1080, height: 1920 });
    expect(deliveryProfileForAspect("16:9")?.resolution).toEqual({ width: 1920, height: 1080 });
  });
});

describe("轨成片规格档（D-502）", () => {
  it("竖屏 / 横屏档分辨率精确等于交付画框，h264、24 ± 0.01 fps、SAR 1、yuv420p", () => {
    const portrait = trackMasterSpecForAspect("9:16");
    const landscape = trackMasterSpecForAspect("16:9");
    expect(portrait.id).toBe("track-master-portrait");
    expect(landscape.id).toBe("track-master-landscape");
    expect(portrait.video?.resolution).toEqual({
      width: { min: 1080, max: 1080 },
      height: { min: 1920, max: 1920 },
    });
    expect(landscape.video?.resolution).toEqual({
      width: { min: 1920, max: 1920 },
      height: { min: 1080, max: 1080 },
    });
    for (const spec of [portrait, landscape]) {
      expect(spec.version).toBe(TRACK_MASTER_POLICY_VERSION);
      expect(spec.video).toMatchObject({
        required: true,
        codecs: ["h264"],
        pixelFormats: ["yuv420p"],
        framesPerSecond: { value: 24, tolerance: 0.01 },
        sampleAspectRatio: { value: 1, tolerance: 0.001 },
      });
    }
  });

  it("策略版本是 track-master-v1", () => {
    expect(TRACK_MASTER_POLICY_VERSION).toBe("track-master-v1");
  });

  it("音轨必须不存在（forbidden），且不要求字幕、不设响度规则", () => {
    for (const aspect of ["9:16", "16:9"] as const) {
      const spec = trackMasterSpecForAspect(aspect);
      expect(spec.audio).toEqual({ forbidden: true });
      expect(spec.subtitles).toBeUndefined();
    }
  });
});
