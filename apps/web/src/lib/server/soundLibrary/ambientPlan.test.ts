import { describe, expect, it } from "vitest";
import { type AmbientPlanShot, type SoundPoolEntry, planAmbient } from "./ambientPlan";
import type { SoundCue } from "./soundCueResolver";

function cue(category: string, extra: Partial<SoundCue> = {}): SoundCue {
  const layer = category.startsWith("amb.") ? "ambient" : "sfx";
  const repeat =
    layer === "ambient" ? "bed" : category === "sfx.keyboard_mouse" ? "loop" : "one_shot";
  return {
    text: category,
    category,
    layer,
    repeat,
    level: "default",
    atSec: null,
    source: "explicit",
    ...extra,
  } as SoundCue;
}

function shot(id: string, startMs: number, patch: Partial<AmbientPlanShot> = {}): AmbientPlanShot {
  return {
    shotId: id,
    sceneKey: "s1",
    startMs,
    durationMs: 5000,
    mode: "tts_driven",
    cues: [],
    dialogueWindows: [],
    ...patch,
  };
}

function entry(id: string, category: string, extra: Partial<SoundPoolEntry> = {}): SoundPoolEntry {
  return {
    id,
    category,
    durationMs: 12_000,
    listeningReview: "unreviewed",
    qaState: "passed",
    state: "active",
    ...extra,
  };
}

const library: SoundPoolEntry[] = [
  entry("rt_a", "amb.room_tone", { listeningReview: "approved" }),
  entry("rt_b", "amb.room_tone"),
  entry("fan_1", "amb.fan_hum"),
  entry("pile_1", "amb.construction_piling"),
  entry("ph_1", "sfx.phone_ui", { durationMs: 900 }),
  entry("pa_1", "sfx.paper", { durationMs: 700 }),
  entry("kb_1", "sfx.keyboard_mouse", { durationMs: 3000 }),
];

const fan = [cue("amb.fan_hum")];

describe("planAmbient 场景环境床（D-416）", () => {
  it("B-416-same-bed：同场景连续镜头用同一条床，读取偏移按时间线累计并对床长取模", () => {
    const shots = [0, 5000, 10_000, 15_000].map((t, i) => shot(`a${i}`, t, { cues: fan }));
    const plan = planAmbient({ projectId: "p", shots, library });
    const primary = plan.beds.filter((b) => b.role === "primary");
    expect(primary.map((b) => b.entryId)).toEqual(["fan_1", "fan_1", "fan_1", "fan_1"]);
    expect(primary.map((b) => b.offsetMs)).toEqual([0, 5000, 10_000, 3000]);
    expect(primary.map((b) => [b.startMs, b.durationMs])).toEqual([
      [0, 5000],
      [5000, 5000],
      [10_000, 5000],
      [15_000, 5000],
    ]);
  });

  it("B-416-scene-change：场景切换处两侧各带 300 ms 交叉淡化，场景内部与首尾不加", () => {
    const shots = [
      shot("a", 0, { cues: fan }),
      shot("b", 5000, { cues: fan }),
      shot("c", 10_000, { sceneKey: "s2", cues: [cue("amb.construction_piling")] }),
    ];
    const beds = planAmbient({ projectId: "p", shots, library }).beds;
    expect(beds.map((b) => [b.fadeInMs, b.fadeOutMs])).toEqual([
      [0, 0],
      [0, 300],
      [300, 0],
    ]);
    expect(beds[2]?.offsetMs).toBe(0);
  });

  it("场景里没有任何环境 cue 时回退房间底噪；已听审通过的候选优先，未听审的不被选中", () => {
    const beds = planAmbient({
      projectId: "p",
      shots: [shot("a", 0), shot("b", 5000, { sceneKey: "other" })],
      library,
    }).beds;
    expect(beds.map((b) => [b.category, b.entryId])).toEqual([
      ["amb.room_tone", "rt_a"],
      ["amb.room_tone", "rt_a"],
    ]);
  });

  it("层次：ambient_only +4 dB、tts_driven 默认 0 dB、silent 只留最低档房间底噪", () => {
    const shots = [
      shot("a", 0, { mode: "ambient_only", cues: fan }),
      shot("b", 5000, { mode: "tts_driven", cues: fan }),
      shot("c", 10_000, { mode: "silent", cues: fan }),
    ];
    const beds = planAmbient({ projectId: "p", shots, library }).beds;
    expect(beds.map((b) => [b.category, b.gainDb])).toEqual([
      ["amb.fan_hum", 4],
      ["amb.fan_hum", 0],
      ["amb.room_tone", -12],
    ]);
  });

  it("带 level=lowest 的房间底噪 cue 也按最低档处理", () => {
    const shots = [
      shot("a", 0, { mode: "ambient_only", cues: [cue("amb.room_tone", { level: "lowest" })] }),
    ];
    const beds = planAmbient({ projectId: "p", shots, library }).beds;
    expect(beds[0]).toMatchObject({ category: "amb.room_tone", gainDb: -12 });
  });

  it("场景主床取出现镜头最多的环境类别，其余环境 cue 作为该镜的附加床", () => {
    const shots = [
      shot("a", 0, { cues: [cue("amb.fan_hum"), cue("amb.construction_piling")] }),
      shot("b", 5000, { cues: fan }),
    ];
    const beds = planAmbient({ projectId: "p", shots, library }).beds;
    expect(beds.map((b) => [b.shotId, b.role, b.category])).toEqual([
      ["a", "primary", "amb.fan_hum"],
      ["a", "extra", "amb.construction_piling"],
      ["b", "primary", "amb.fan_hum"],
    ]);
  });

  it("选床确定且可复现；用户覆盖按「场景键|类别」生效；被拒绝与未通过的条目不入候选", () => {
    const pool = [
      entry("f1", "amb.fan_hum"),
      entry("f2", "amb.fan_hum"),
      entry("f3", "amb.fan_hum"),
      entry("f_bad", "amb.fan_hum", { listeningReview: "rejected" }),
      entry("f_qa", "amb.fan_hum", { qaState: "failed" }),
      entry("f_old", "amb.fan_hum", { state: "retired" }),
    ];
    const run = (projectId: string, overrides?: Record<string, string>) =>
      planAmbient({ projectId, shots: [shot("a", 0, { cues: fan })], library: pool, overrides })
        .beds[0]?.entryId;
    expect(run("p")).toBe(run("p"));
    const picks = new Set(["p1", "p2", "p3", "p4", "p5", "p6"].map((p) => run(p)));
    expect([...picks].every((id) => ["f1", "f2", "f3"].includes(id as string))).toBe(true);
    expect(picks.size).toBeGreaterThan(1);
    expect(run("p", { "s1|amb.fan_hum": "f3" })).toBe("f3");
    expect(run("p", { "s1|amb.fan_hum": "f_bad" })).not.toBe("f_bad");
  });

  it("库里没有该类别的候选时给 bed_missing，不产出该床", () => {
    const plan = planAmbient({
      projectId: "p",
      shots: [shot("a", 0, { cues: [cue("amb.wind")] })],
      library,
    });
    expect(plan.beds).toEqual([]);
    expect(plan.warnings).toEqual([{ code: "bed_missing", shotId: "a", category: "amb.wind" }]);
  });
});

describe("planAmbient 镜头音效排布（D-416）", () => {
  it("一次性音效在 [0.25 s, 镜长-0.5 s) 内按描述顺序均匀分布，换算成时间线绝对时刻", () => {
    const shots = [
      shot("a", 20_000, { durationMs: 6000, cues: [cue("sfx.phone_ui"), cue("sfx.paper")] }),
    ];
    const sfx = planAmbient({ projectId: "p", shots, library }).sfx;
    expect(sfx.map((s) => [s.category, s.entryId, s.atMs])).toEqual([
      ["sfx.phone_ui", "ph_1", 20_000 + 1563],
      ["sfx.paper", "pa_1", 20_000 + 4188],
    ]);
  });

  it("tts_driven 镜头的一次性音效 −3 dB，其余 0 dB", () => {
    const mk = (mode: AmbientPlanShot["mode"]) =>
      planAmbient({
        projectId: "p",
        shots: [shot("a", 0, { mode, cues: [cue("sfx.paper")] })],
        library,
      }).sfx[0]?.gainDb;
    expect(mk("tts_driven")).toBe(-3);
    expect(mk("ambient_only")).toBe(0);
  });

  it("结构化 atSec 优先于均匀分布，并夹在镜头范围内", () => {
    const shots = [
      shot("a", 0, {
        cues: [cue("sfx.paper", { atSec: 2 }), cue("sfx.phone_ui", { atSec: 99 })],
      }),
    ];
    const sfx = planAmbient({ projectId: "p", shots, library }).sfx;
    expect(sfx.map((s) => s.atMs)).toEqual([2000, 4500]);
  });

  it("B-416-avoid-line：音效落在台词起始 ±150 ms 内时被推到起始后 150 ms", () => {
    const shots = [
      shot("a", 0, {
        durationMs: 6000,
        cues: [cue("sfx.phone_ui", { atSec: 1.55 })],
        dialogueWindows: [{ startMs: 1500, endMs: 3000 }],
      }),
    ];
    const sfx = planAmbient({ projectId: "p", shots, library }).sfx;
    expect(sfx[0]?.atMs).toBe(1650);
  });

  it("多句台词起始相邻时反复推开，直到离开所有窗口", () => {
    const shots = [
      shot("a", 0, {
        durationMs: 8000,
        cues: [cue("sfx.phone_ui", { atSec: 1.5 })],
        dialogueWindows: [
          { startMs: 1500, endMs: 1600 },
          { startMs: 1700, endMs: 2500 },
        ],
      }),
    ];
    const at = planAmbient({ projectId: "p", shots, library }).sfx[0]?.atMs ?? 0;
    for (const start of [1500, 1700]) expect(Math.abs(at - start)).toBeGreaterThanOrEqual(150);
  });

  it("loop 类音效铺满整镜，不做时点排布", () => {
    const shots = [shot("a", 7000, { durationMs: 4000, cues: [cue("sfx.keyboard_mouse")] })];
    const sfx = planAmbient({ projectId: "p", shots, library }).sfx;
    expect(sfx[0]).toMatchObject({ atMs: 7000, durationMs: 4000, loop: true });
  });

  it("库里没有该类别的音效时给 sfx_entry_missing，不产出该音效", () => {
    const plan = planAmbient({
      projectId: "p",
      shots: [shot("a", 0, { cues: [cue("sfx.door")] })],
      library,
    });
    expect(plan.sfx).toEqual([]);
    expect(plan.warnings).toEqual([
      { code: "sfx_entry_missing", shotId: "a", category: "sfx.door" },
    ]);
  });

  it("阈值可注入", () => {
    const plan = planAmbient(
      { projectId: "p", shots: [shot("a", 0, { mode: "silent", cues: [] })], library },
      { silentGainDb: -20 },
    );
    expect(plan.beds[0]?.gainDb).toBe(-20);
  });
});
