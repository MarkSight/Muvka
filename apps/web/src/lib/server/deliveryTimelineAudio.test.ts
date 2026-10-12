/**
 * 交付时间线的音频冻结与 stem 规划（D-417 / D-418）：纯函数部分。
 * 期望来自设计稿：`delivery_timeline_items.audio` 记录 ambient / sfx / music 的素材条目与媒体版本 id 及电平，
 * 指纹随之变化（`audio` 本来就在 `resolveSnapshot` 的指纹里）；连续同床镜头合并成一段不重启；
 * 三条 stem 时间零点与时间线一致；`cc_by` 条目汇总成署名清单，其他授权不进署名。
 */
import { describe, expect, it } from "vitest";
import {
  buildSoundAttributionText,
  buildTimelineAudioJson,
  parseTimelineAudioFreeze,
  planTimelineStems,
} from "./deliveryTimeline";

const freeze = {
  ambient: { entryId: "snd_a", mediaVersionId: "mv_a", offsetMs: 1000, gainDb: -18 },
  sfx: [
    { entryId: "snd_s2", mediaVersionId: "mv_s2", atMs: 2500, gainDb: -3 },
    { entryId: "snd_s1", mediaVersionId: "mv_s1", atMs: 500, gainDb: -3 },
  ],
  music: {
    entryId: "snd_m",
    mediaVersionId: "mv_m",
    offsetMs: 0,
    gainDb: -10,
    fadeInMs: 1500,
    fadeOutMs: 2000,
  },
};

describe("buildTimelineAudioJson / parseTimelineAudioFreeze", () => {
  it("sfx 按时间排序，往返无损", () => {
    const json = buildTimelineAudioJson(freeze);
    expect((json.sfx as Array<{ atMs: number }>).map((s) => s.atMs)).toEqual([500, 2500]);
    expect(parseTimelineAudioFreeze(json)).toEqual({
      ...freeze,
      sfx: [freeze.sfx[1], freeze.sfx[0]],
    });
  });

  it("空对象表示没有分层音频", () => {
    expect(parseTimelineAudioFreeze({})).toBeNull();
  });

  it("字段缺失 / 非有限数抛 timeline_audio_invalid", () => {
    expect(() => parseTimelineAudioFreeze({ ambient: { entryId: "x" } })).toThrow(
      "timeline_audio_invalid",
    );
    expect(() =>
      buildTimelineAudioJson({
        sfx: [{ entryId: "a", mediaVersionId: "b", atMs: Number.NaN, gainDb: 0 }],
      }),
    ).toThrow("timeline_audio_invalid");
  });
});

describe("planTimelineStems", () => {
  const files: Record<string, { path: string; durationMs: number }> = {
    mv_a: { path: "/lib/a.wav", durationMs: 24_000 },
    mv_s1: { path: "/lib/s1.wav", durationMs: 1000 },
    mv_s2: { path: "/lib/s2.wav", durationMs: 1300 },
    mv_m: { path: "/lib/m.wav", durationMs: 40_000 },
  };
  const resolve = (id: string) => files[id] ?? null;

  it("条目起点累计成时间线绝对时间；sfx 的 atMs 相对条目起点", () => {
    const plan = planTimelineStems(
      [{ startMs: 10_000, durationMs: 6000, audio: buildTimelineAudioJson(freeze) }],
      resolve,
    );
    const bed = plan.ambient.find((i) => i.path === "/lib/a.wav");
    expect(bed).toMatchObject({
      startMs: 10_000,
      durationMs: 6000,
      readOffsetMs: 1000,
      loop: true,
      gainDb: -18,
    });
    const shots = plan.ambient.filter((i) => i.path !== "/lib/a.wav");
    expect(shots.map((s) => s.startMs)).toEqual([10_500, 12_500]);
    expect(plan.music[0]).toMatchObject({
      startMs: 10_000,
      loop: true,
      fadeInMs: 1500,
      fadeOutMs: 2000,
    });
    expect(plan.missing).toEqual([]);
  });

  it("连续镜头同一床且读取偏移衔接：合并成一段，不在剪切点重启", () => {
    const bedAt = (offsetMs: number) =>
      buildTimelineAudioJson({
        ambient: { entryId: "snd_a", mediaVersionId: "mv_a", offsetMs, gainDb: -18 },
        sfx: [],
      });
    const plan = planTimelineStems(
      [
        { startMs: 0, durationMs: 4000, audio: bedAt(0) },
        { startMs: 4000, durationMs: 3000, audio: bedAt(4000) },
      ],
      resolve,
    );
    expect(plan.ambient).toHaveLength(1);
    expect(plan.ambient[0]).toMatchObject({ startMs: 0, durationMs: 7000, readOffsetMs: 0 });
  });

  it("素材文件解析不到：记入 missing，不静默丢", () => {
    const plan = planTimelineStems(
      [{ startMs: 0, durationMs: 1000, audio: buildTimelineAudioJson(freeze) }],
      () => null,
    );
    expect([...plan.missing].sort()).toEqual(["mv_a", "mv_m", "mv_s1", "mv_s2"]);
    expect(plan.ambient).toEqual([]);
  });
});

describe("buildSoundAttributionText", () => {
  it("只汇总 cc_by，去重、按标题排序；没有则空串", () => {
    const text = buildSoundAttributionText([
      {
        entryId: "1",
        title: "Zeta rain",
        license: { kind: "cc_by", attribution: "A. Author, CC BY 4.0" },
      },
      { entryId: "2", title: "Own piling", license: { kind: "own" } },
      {
        entryId: "1",
        title: "Zeta rain",
        license: { kind: "cc_by", attribution: "A. Author, CC BY 4.0" },
      },
      {
        entryId: "3",
        title: "Alpha wind",
        license: { kind: "cc_by", attribution: "B. Maker, CC BY 4.0" },
      },
    ]);
    expect(text).toBe(
      "Sound credits\n\n- Alpha wind: B. Maker, CC BY 4.0\n- Zeta rain: A. Author, CC BY 4.0\n",
    );
    expect(
      buildSoundAttributionText([{ entryId: "2", title: "x", license: { kind: "cc0" } }]),
    ).toBe("");
  });

  it("cc_by 缺署名抛 sound_attribution_missing", () => {
    expect(() =>
      buildSoundAttributionText([{ entryId: "1", title: "x", license: { kind: "cc_by" } }]),
    ).toThrow("sound_attribution_missing");
  });
});
