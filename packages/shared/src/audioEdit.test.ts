import { describe, expect, expectTypeOf, it } from "vitest";
import {
  AUDIO_EDIT_SAMPLE_RATE_HZ,
  type AudioDerivationKind,
  type AudioEditRequest,
  AudioEditRequestSchema,
  audioEditDerivation,
  audioEditHash,
  expectedOutputSamples,
  resolveSpeedFactor,
} from "./audioEdit.js";
import type { MediaDerivationKind } from "./mediaDerivation.js";

const clip = (sourceCandidateId: string, startMs: number, endMs: number) => ({
  kind: "clip" as const,
  sourceCandidateId,
  startMs,
  endMs,
});
const factor = (value: number) => ({ kind: "factor" as const, value });

const whole = (segments: unknown[], speed: unknown = factor(1)) =>
  AudioEditRequestSchema.parse({
    mode: "whole",
    sourceCandidateId: "cand_a",
    requestId: "req-12345678",
    edit: { segments, speed },
  });

describe("AudioEditRequestSchema", () => {
  it("接受整段与逐句两种模式", () => {
    expect(whole([clip("cand_a", 0, 1000)]).mode).toBe("whole");
    const lines = AudioEditRequestSchema.parse({
      mode: "lines",
      sourceCandidateId: "cand_a",
      requestId: "req-12345678",
      lines: [{ lineId: "l1", segments: [clip("c1", 0, 500)], speed: factor(1.25) }],
    });
    expect(lines.mode).toBe("lines");
  });

  it("拒绝空区间、只有静音、倍率越界、重复 lineId 与多余字段", () => {
    const base = { mode: "whole", sourceCandidateId: "a", requestId: "req-12345678" };
    const parse = (edit: unknown) => AudioEditRequestSchema.safeParse({ ...base, edit }).success;
    expect(parse({ segments: [clip("a", 100, 100)], speed: factor(1) })).toBe(false);
    expect(parse({ segments: [{ kind: "silence", durationMs: 100 }], speed: factor(1) })).toBe(
      false,
    );
    expect(parse({ segments: [clip("a", 0, 100)], speed: factor(2.5) })).toBe(false);
    expect(parse({ segments: [clip("a", 0, 100)], speed: factor(0.4) })).toBe(false);
    expect(parse({ segments: [clip("a", 0, 100)], speed: factor(1), extra: 1 })).toBe(false);
    const dup = {
      mode: "lines",
      sourceCandidateId: "a",
      requestId: "req-12345678",
      lines: [
        { lineId: "l1", segments: [clip("a", 0, 100)], speed: factor(1) },
        { lineId: "l1", segments: [clip("a", 0, 100)], speed: factor(1) },
      ],
    };
    expect(AudioEditRequestSchema.safeParse(dup).success).toBe(false);
  });
});

describe("样本换算", () => {
  it("毫秒 × 48 无舍入：倍率 1 时输出样本数恰好等于各段样本之和", () => {
    const request = whole([
      clip("cand_a", 0, 1001),
      { kind: "silence", durationMs: 333 },
      clip("cand_a", 2000, 2007),
    ]);
    if (request.mode !== "whole") throw new Error("mode");
    const samples = expectedOutputSamples(request.edit, 1001 + 7);
    expect(samples).toBe((1001 + 333 + 7) * (AUDIO_EDIT_SAMPLE_RATE_HZ / 1000));
    expect(Number.isInteger(samples)).toBe(true);
  });

  it("变速时按倍率缩放并取整", () => {
    const request = whole([clip("cand_a", 0, 1000)], factor(2));
    if (request.mode !== "whole") throw new Error("mode");
    expect(expectedOutputSamples(request.edit, 1000)).toBe(24_000);
  });

  it("fit 倍率 = 总长 / 目标，越界抛 audio_edit_fit_out_of_range", () => {
    expect(resolveSpeedFactor(1500, { kind: "fit", targetMs: 1000 })).toBe(1.5);
    expect(() => resolveSpeedFactor(5000, { kind: "fit", targetMs: 1000 })).toThrow(
      "audio_edit_fit_out_of_range",
    );
    expect(resolveSpeedFactor(1000, factor(0.75))).toBe(0.75);
  });
});

describe("audioEditDerivation", () => {
  const durations = new Map([["cand_a", 1000]]);
  const current = new Map<string, string>();
  const derive = (request: AudioEditRequest) => audioEditDerivation(request, current, durations);

  it("多个 clip、含静音或换了「取」→ audio_splice", () => {
    expect(derive(whole([clip("cand_a", 0, 400), clip("cand_a", 600, 1000)]))).toBe("audio_splice");
    expect(derive(whole([clip("cand_a", 0, 1000), { kind: "silence", durationMs: 200 }]))).toBe(
      "audio_splice",
    );
    expect(derive(whole([clip("cand_other", 0, 1000)]))).toBe("audio_splice");
  });

  it("单 clip 非全长 → audio_trim；全长只变速 → audio_speed；全长且倍率 1 → 拒绝 noop", () => {
    expect(derive(whole([clip("cand_a", 100, 1000)]))).toBe("audio_trim");
    expect(derive(whole([clip("cand_a", 0, 900)]))).toBe("audio_trim");
    expect(derive(whole([clip("cand_a", 0, 1000)], factor(1.5)))).toBe("audio_speed");
    expect(() => derive(whole([clip("cand_a", 0, 1000)]))).toThrow("audio_edit_noop");
  });

  it("逐句模式按每句当前候选判定，聚合整次编辑", () => {
    const request = AudioEditRequestSchema.parse({
      mode: "lines",
      sourceCandidateId: "cand_a",
      requestId: "req-12345678",
      lines: [
        { lineId: "l1", segments: [clip("c1", 0, 500)], speed: factor(1.25) },
        { lineId: "l2", segments: [clip("c2x", 0, 500)], speed: factor(1) },
      ],
    });
    const lineCurrent = new Map([
      ["l1", "c1"],
      ["l2", "c2"],
    ]);
    expect(audioEditDerivation(request, lineCurrent, new Map([["c1", 500]]))).toBe("audio_splice");
  });

  it("哈希忽略 requestId", () => {
    const left = whole([clip("cand_a", 0, 500)]);
    const right = AudioEditRequestSchema.parse({ ...left, requestId: "another-request" });
    const hash = (text: string) => `h:${text}`;
    expect(audioEditHash(left, hash)).toBe(audioEditHash(right, hash));
    expect(audioEditHash(left, hash)).not.toContain("req-12345678");
  });

  it("AudioDerivationKind 是 MediaDerivationKind 的子集", () => {
    expectTypeOf<AudioDerivationKind>().toExtend<MediaDerivationKind>();
  });
});
