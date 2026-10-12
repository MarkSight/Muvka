import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHOT_AUDIO_TIMING,
  type ShotAudioRosterEntry,
  estimateLineMs,
  planShotAudio,
  planShotTiming,
} from "./shotAudioPlan";

const roster: ShotAudioRosterEntry[] = [
  { assetId: "a_lin", name: "林晚", aliases: ["晚晚"] },
  { assetId: "a_zhou", name: "周岚", aliases: [] },
  { assetId: "a_su", name: "苏澄", aliases: [] },
];

describe("planShotAudio 模式（D-301）", () => {
  it("B-301-dialogue：两句对白加音效为 tts_driven，lines 两条，sfx 保留", () => {
    const plan = planShotAudio({
      dialogue: [
        { characterAssetId: "a_lin", speaker: "林晚", line: "你来了。", kind: "dialogue" },
        { characterAssetId: "a_zhou", speaker: "周岚", line: "我来拿文件。", kind: "dialogue" },
      ],
      soundEffects: [{ text: "空调低鸣", category: "amb.hvac_aircon" }],
      roster,
    });
    expect(plan.mode).toBe("tts_driven");
    expect(plan.lines).toHaveLength(2);
    expect(plan.lines.map((l) => l.speakerAssetId)).toEqual(["a_lin", "a_zhou"]);
    expect(plan.lines.every((l) => l.inFrame)).toBe(true);
    expect(plan.sfx).toEqual([{ text: "空调低鸣", category: "amb.hvac_aircon" }]);
    expect(plan.lines.map((l) => l.lineId)).toEqual(["l1", "l2"]);
  });

  it("B-301-os：只有林晚（OS）为 tts_driven，该句 inFrame=false 且仍解析到林晚资产", () => {
    const plan = planShotAudio({
      dialogue: [
        { characterAssetId: null, speaker: "林晚（OS）", line: "别怕。", kind: "dialogue" },
      ],
      soundEffects: [],
      roster,
    });
    expect(plan.mode).toBe("tts_driven");
    expect(plan.lines[0]).toMatchObject({
      speakerAssetId: "a_lin",
      inFrame: false,
      kind: "inner_monologue",
    });
    expect(plan.hasInFrameSpeaker).toBe(false);
  });

  it("kind 为旁白 / 画外音 / 内心独白时均不驱动口型", () => {
    const plan = planShotAudio({
      dialogue: [
        { characterAssetId: null, speaker: "", line: "三年前。", kind: "narration" },
        { characterAssetId: "a_su", speaker: "苏澄", line: "他还在。", kind: "voiceover" },
        { characterAssetId: "a_lin", speaker: "林晚", line: "我知道。", kind: "inner_monologue" },
      ],
      soundEffects: [],
      roster,
    });
    expect(plan.lines.map((l) => l.inFrame)).toEqual([false, false, false]);
    expect(plan.lines[0]).toMatchObject({ narrator: true, kind: "narration" });
    expect(plan.warnings).toEqual([]);
  });

  it("B-301-ambient：无对白有音效为 ambient_only", () => {
    const plan = planShotAudio({
      dialogue: [],
      soundEffects: [{ text: "风扇嗡鸣", category: "amb.fan_hum", atSec: 0.5 }],
      roster,
    });
    expect(plan.mode).toBe("ambient_only");
    expect(plan.lines).toEqual([]);
    expect(plan.sfx).toEqual([{ text: "风扇嗡鸣", category: "amb.fan_hum", atSec: 0.5 }]);
  });

  it("B-301-silent：都没有为 silent；空白台词与空白音效被忽略", () => {
    expect(planShotAudio({ dialogue: [], soundEffects: [], roster }).mode).toBe("silent");
    const blank = planShotAudio({
      dialogue: [{ characterAssetId: "a_lin", speaker: "林晚", line: "  ", kind: "dialogue" }],
      soundEffects: [{ text: " ", category: "sfx.door" }],
      roster,
    });
    expect(blank.mode).toBe("silent");
  });
});

describe("planShotAudio 说话人解析（D-302）", () => {
  it("B-302-null-id：characterAssetId 为空时按括注前名字匹配，括注保留为语气提示", () => {
    const plan = planShotAudio({
      dialogue: [
        {
          characterAssetId: null,
          speaker: "周岚（电话，低）",
          line: "文件在桌上。",
          kind: "dialogue",
        },
      ],
      soundEffects: [],
      roster,
    });
    expect(plan.lines[0]).toMatchObject({
      speakerAssetId: "a_zhou",
      speaker: "周岚",
      toneHint: "电话，低",
      narrator: false,
    });
    expect(plan.warnings).toEqual([]);
  });

  it("characterAssetId 优先于名字；别名与半角括号可匹配", () => {
    const plan = planShotAudio({
      dialogue: [
        { characterAssetId: "a_su", speaker: "林晚", line: "x", kind: "dialogue" },
        { characterAssetId: null, speaker: "晚晚(笑)", line: "y", kind: "dialogue" },
      ],
      soundEffects: [],
      roster,
    });
    expect(plan.lines[0]?.speakerAssetId).toBe("a_su");
    expect(plan.lines[1]).toMatchObject({ speakerAssetId: "a_lin", toneHint: "笑" });
  });

  it("B-302-unresolved：说话人为空串归 narrator 并给 speaker_unresolved 警示", () => {
    const plan = planShotAudio({
      dialogue: [
        { characterAssetId: null, speaker: "", line: "别怕。这是唯一的办法。", kind: "dialogue" },
      ],
      soundEffects: [],
      roster,
    });
    expect(plan.lines[0]).toMatchObject({ speakerAssetId: null, narrator: true });
    expect(plan.warnings).toEqual([{ code: "speaker_unresolved", lineId: "l1" }]);
  });

  it("名字不在名册中同样 speaker_unresolved，但保留原说话人名", () => {
    const plan = planShotAudio({
      dialogue: [{ characterAssetId: null, speaker: "路人甲", line: "让一让。", kind: "dialogue" }],
      soundEffects: [],
      roster,
    });
    expect(plan.lines[0]).toMatchObject({ speaker: "路人甲", narrator: true });
    expect(plan.warnings[0]?.code).toBe("speaker_unresolved");
  });
});

describe("estimateLineMs", () => {
  it("按 4.5 字 / 秒估算且忽略标点与空白", () => {
    expect(estimateLineMs("一二三四五六七八九")).toBe(2000);
    expect(estimateLineMs("一二三，四五。 六七八九！")).toBe(2000);
    expect(estimateLineMs("")).toBe(0);
  });

  it("速率可注入", () => {
    expect(estimateLineMs("一二三四", { charsPerSecond: 2 })).toBe(2000);
  });
});

describe("planShotTiming 时长对齐（D-309 / D-310）", () => {
  it("B-309-duration：3 句 1.2/2.0/1.5 s 取不小于需时的最小 17k+5 帧", () => {
    const timing = planShotTiming([
      { ms: 1200, speaker: "a_lin" },
      { ms: 2000, speaker: "a_lin" },
      { ms: 1500, speaker: "a_lin" },
    ]);
    // 300 + 4700 + 250*2 + 400
    expect(timing.needMs).toBe(5900);
    expect(timing.frameCount).toBe(158);
    expect(timing.frameCount % 17).toBe(5);
    expect(timing.durationMs).toBe(Math.round((158 / 24) * 1000));
    expect(timing.durationMs).toBeGreaterThanOrEqual(timing.needMs);
    expect(timing.overflow).toBe(false);
    expect(timing.split).toBeNull();
  });

  it("短台词落到网格下限 124 帧", () => {
    const timing = planShotTiming([{ ms: 800, speaker: "a_lin" }]);
    expect(timing.frameCount).toBe(124);
  });

  it("说话人切换的句间隙用 400 ms", () => {
    const timing = planShotTiming([
      { ms: 1000, speaker: "a_lin" },
      { ms: 1000, speaker: "a_zhou" },
    ]);
    expect(timing.needMs).toBe(300 + 2000 + 400 + 400);
  });

  it("B-309-overflow：需时 16 s 返回 dialogue_overflow，不截断台词并给出拆镜分组", () => {
    const timing = planShotTiming([
      { ms: 4000, speaker: "a_lin" },
      { ms: 4000, speaker: "a_lin" },
      { ms: 4000, speaker: "a_lin" },
      { ms: 2400, speaker: "a_lin" },
    ]);
    expect(timing.needMs).toBe(300 + 14400 + 750 + 400);
    expect(timing.overflow).toBe(true);
    expect(timing.frameCount).toBe(DEFAULT_SHOT_AUDIO_TIMING.frameGrid.max);
    expect(timing.split?.reason).toBe("dialogue_overflow");
    const flat = timing.split?.groups.flat();
    expect(flat).toEqual([0, 1, 2, 3]);
    expect(timing.split?.groups.length).toBeGreaterThanOrEqual(2);
    for (const group of timing.split?.groups ?? []) {
      const ms = group.map((i) => [4000, 4000, 4000, 2400][i] ?? 0);
      expect(ms.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(15000);
    }
  });

  it("单句本身超过上限时无法拆开，标 oversizedLines", () => {
    const timing = planShotTiming([
      { ms: 16000, speaker: "a_lin" },
      { ms: 1000, speaker: "a_lin" },
    ]);
    expect(timing.overflow).toBe(true);
    expect(timing.split?.oversizedLines).toEqual([0]);
  });

  it("说话人 ≥3 时按 too_many_speakers 拆镜，每组至多 2 人", () => {
    const timing = planShotTiming([
      { ms: 1000, speaker: "a_lin" },
      { ms: 1000, speaker: "a_zhou" },
      { ms: 1000, speaker: "a_su" },
    ]);
    expect(timing.overflow).toBe(false);
    expect(timing.split?.reason).toBe("too_many_speakers");
    expect(timing.split?.groups).toEqual([[0, 1], [2]]);
  });

  it("两人交替且双人同框时建议拆成正反打（按连续同人段）", () => {
    const lines = [
      { ms: 1000, speaker: "a_lin" },
      { ms: 1000, speaker: "a_su" },
      { ms: 1000, speaker: "a_lin" },
    ];
    expect(planShotTiming(lines).split).toBeNull();
    const timing = planShotTiming(lines, { twoShot: true });
    expect(timing.split?.reason).toBe("reverse_shot");
    expect(timing.split?.groups).toEqual([[0], [1], [2]]);
  });

  it("阈值全部可注入", () => {
    const timing = planShotTiming([{ ms: 1000, speaker: "a" }], {
      leadMs: 0,
      tailMs: 0,
      frameGrid: { step: 10, offset: 0, min: 20, max: 100 },
      fps: 10,
    });
    expect(timing.needMs).toBe(1000);
    expect(timing.frameCount).toBe(20);
  });

  it("没有台词时需时为 0 且不溢出", () => {
    const timing = planShotTiming([]);
    expect(timing.needMs).toBe(0);
    expect(timing.overflow).toBe(false);
    expect(timing.frameCount).toBe(124);
  });
});
