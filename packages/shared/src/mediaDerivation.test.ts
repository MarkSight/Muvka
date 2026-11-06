import { describe, expect, it } from "vitest";
import { audioEditHash } from "./audioEdit.js";
import { AudioEditRequestSchema } from "./audioEdit.js";
import {
  MediaDerivationKind,
  MediaDerivationParamsSchema,
  gridDerivationKey,
  refineDerivationKey,
} from "./mediaDerivation.js";
import { LIGHTING_PRESETS } from "./visualDirection.js";

const layout = {
  rows: 2,
  cols: 2,
  margin: { top: 0, right: 0, bottom: 0, left: 0 },
  gutter: { x: 0, y: 0 },
  insetPx: 0,
};

describe("MediaDerivationParamsSchema", () => {
  it("四个图像成员各自可解析", () => {
    const samples = [
      { kind: "inpaint", prompt: "换成红色", featherPx: 4, model: "p::m" },
      { kind: "mark_edit", instruction: "去掉标记处的人", hasMarkup: true, model: "p::m" },
      {
        kind: "grid_split",
        layout,
        cell: { row: 0, col: 1 },
        rect: { x: 100, y: 0, width: 100, height: 100 },
      },
      {
        kind: "view_relight",
        lighting: { version: 1, preset: "rembrandt", ...LIGHTING_PRESETS.rembrandt },
        model: "p::m",
      },
    ];
    for (const sample of samples) {
      expect(MediaDerivationParamsSchema.safeParse(sample).success, sample.kind).toBe(true);
    }
  });

  it("三个音频成员可解析，多余字段与未知 kind 被拒", () => {
    const request = AudioEditRequestSchema.parse({
      mode: "whole",
      sourceCandidateId: "cand_a",
      requestId: "req-12345678",
      edit: {
        segments: [{ kind: "clip", sourceCandidateId: "cand_a", startMs: 0, endMs: 500 }],
        speed: { kind: "factor", value: 1.25 },
      },
    });
    const { requestId: _requestId, ...spec } = request;
    for (const kind of ["audio_trim", "audio_splice", "audio_speed"]) {
      const params = {
        kind,
        mode: "whole",
        editHash: audioEditHash(request, () => "a".repeat(32)),
        spec,
        speedFactors: { whole: 1.25 },
      };
      expect(MediaDerivationParamsSchema.safeParse(params).success, kind).toBe(true);
      expect(MediaDerivationParamsSchema.safeParse({ ...params, extra: 1 }).success, kind).toBe(
        false,
      );
      expect(
        MediaDerivationParamsSchema.safeParse({ ...params, speedFactors: { whole: 3 } }).success,
        kind,
      ).toBe(false);
    }
    expect(MediaDerivationParamsSchema.safeParse({ kind: "unknown" }).success).toBe(false);
  });

  it("图像成员拒绝多余字段与非法值", () => {
    expect(
      MediaDerivationParamsSchema.safeParse({
        kind: "inpaint",
        prompt: "x",
        featherPx: 4,
        model: "p::m",
        extra: 1,
      }).success,
    ).toBe(false);
    expect(
      MediaDerivationParamsSchema.safeParse({
        kind: "inpaint",
        prompt: "",
        featherPx: 4,
        model: "m",
      }).success,
    ).toBe(false);
  });

  it("衍生方式集合包含图像四类与音频三类", () => {
    expect(MediaDerivationKind.options).toEqual([
      "inpaint",
      "mark_edit",
      "grid_split",
      "view_relight",
      "audio_trim",
      "audio_splice",
      "audio_speed",
    ]);
  });
});

describe("derivation_key 规则", () => {
  it("精修与宫格幂等键格式固定", () => {
    expect(refineDerivationKey("tsk_1")).toBe("refine:tsk_1");
    expect(gridDerivationKey("tsk_1", 2, 0)).toBe("grid:tsk_1:r2c0");
  });
});
