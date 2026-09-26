/**
 * Vidu Q3 的端点编译守护（T016）。
 *
 * 守护的契约：四种 mode 映射到官方 `/ent/v2` 路径——text/first/first_last/reference
 * 分别走 text2video、img2video、start-end2video、reference2video；不显式给 mode 时
 * 沿用旧的 text 推断；`seed`、`audio`/`audio_type`、`off_peak` 只在显式设置时出现；
 * 帧与参考图互斥、空参考集在编译前就被拒。
 * fixture 里的 URL、`requestKey` 与 prompt 都是固定字面量，无随机数与时钟依赖。
 * @see docs/designs/2026-09-11-首页会话式生成与项目选择.md（D-019 Vidu Q3 合同）
 */
import { describe, expect, it } from "vitest";
import { VIDU_Q3_TURBO_MODEL } from "../productionProfiles.js";
import { buildViduRequest, validateVendorVideoParams } from "../vendorVideo.js";

const base = {
  modelName: VIDU_Q3_TURBO_MODEL,
  prompt: "fog rolling over terraced fields",
  durationSec: 8,
  resolution: "720p",
  aspect: "16:9",
  generateAudio: false,
  requestKey: "req-vidu-1",
};

describe("Vidu Q3 endpoint compilation (T016, D-019)", () => {
  it("maps each mode to its official /ent/v2 endpoint", () => {
    expect(buildViduRequest({ ...base, mode: "text" }).path).toBe("/text2video");
    expect(buildViduRequest({ ...base, mode: "first", firstFrame: "https://m/1.png" }).path).toBe(
      "/img2video",
    );
    expect(
      buildViduRequest({
        ...base,
        mode: "first_last",
        firstFrame: "https://m/1.png",
        lastFrame: "https://m/2.png",
      }).path,
    ).toBe("/start-end2video");
    expect(
      buildViduRequest({
        ...base,
        mode: "reference",
        referenceImages: [{ url: "https://m/r.png", role: "identity" }],
      }).path,
    ).toBe("/reference2video");
    // 保留旧行为：不显式给 mode 时按 text 推断。
    expect(buildViduRequest({ ...base }).path).toBe("/text2video");
  });

  it("passes seed, audio/audio_type and off_peak through only when explicitly set", () => {
    const plain = buildViduRequest({ ...base, mode: "text" }).body;
    expect("seed" in plain).toBe(false);
    expect("audio" in plain).toBe(false);
    expect("off_peak" in plain).toBe(false);

    const full = buildViduRequest({
      ...base,
      mode: "text",
      seed: 42,
      generateAudio: true,
      audioType: "dialogue",
      offPeak: true,
    }).body;
    expect(full.seed).toBe(42);
    expect(full.audio).toBe(true);
    expect(full.audio_type).toBe("dialogue");
    expect(full.off_peak).toBe(true);
  });

  it("compiles references for reference2video without frames in images", () => {
    const request = buildViduRequest({
      ...base,
      mode: "reference",
      referenceImages: [
        { url: "https://m/a.png", role: "identity" },
        { url: "https://m/b.png", role: "style" },
      ],
    });
    expect(request.body.references).toEqual([
      { url: "https://m/a.png", role: "identity" },
      { url: "https://m/b.png", role: "style" },
    ]);
    expect("images" in request.body).toBe(false);
  });

  it("rejects frame/reference mixing and empty reference sets before compile", () => {
    expect(() =>
      validateVendorVideoParams("vidu_video", {
        ...base,
        mode: "reference",
        firstFrame: "https://m/1.png",
        referenceImages: [{ url: "https://m/r.png", role: "identity" }],
      }),
    ).toThrow(/cannot combine/);
    expect(() => validateVendorVideoParams("vidu_video", { ...base, mode: "reference" })).toThrow(
      /requires at least one reference image/,
    );
  });
});
