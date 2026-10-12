import { describe, expect, it } from "vitest";
import type { SoundPoolEntry } from "./ambientPlan";
import { type MusicPlanShot, classifyMood, planMusic } from "./musicPlan";

function shot(
  id: string,
  startMs: number,
  emotion: string,
  patch: Partial<MusicPlanShot> = {},
): MusicPlanShot {
  return {
    shotId: id,
    sceneKey: "s1",
    startMs,
    durationMs: 5000,
    emotion,
    hasDialogue: true,
    ...patch,
  };
}

function track(id: string, category: string, extra: Partial<SoundPoolEntry> = {}): SoundPoolEntry {
  return {
    id,
    category,
    durationMs: 60_000,
    listeningReview: "unreviewed",
    qaState: "passed",
    state: "active",
    loopable: true,
    ...extra,
  };
}

const library: SoundPoolEntry[] = [
  track("t_low", "music.tension_low"),
  track("t_sus", "music.suspense"),
  track("t_cold", "music.cold_calm"),
  track("t_res", "music.resolve"),
  track("t_rel", "music.release"),
  track("sting", "music.hook_sting", { durationMs: 3000, loopable: false }),
];

/** n 个 5 s 镜头，同一场景、同一情绪。 */
function scene(prefix: string, sceneKey: string, from: number, n: number, emotion: string) {
  return Array.from({ length: n }, (_, i) =>
    shot(`${prefix}${i}`, from + i * 5000, emotion, { sceneKey }),
  );
}

describe("classifyMood（D-419）", () => {
  it("按关键词归桶，优先级为悬疑 > 压迫 > 冷静 > 决断 > 释然；不认识的返回 null", () => {
    expect(classifyMood("压抑空旷")).toBe("music.tension_low");
    expect(classifyMood("凝重警觉")).toBe("music.suspense");
    expect(classifyMood("冷静克制")).toBe("music.cold_calm");
    expect(classifyMood("决断反击")).toBe("music.resolve");
    expect(classifyMood("释然温暖")).toBe("music.release");
    expect(classifyMood("时间跳转")).toBeNull();
    expect(classifyMood("")).toBeNull();
  });
});

describe("planMusic 配乐规划（D-419）", () => {
  it("B-419-dominant：压迫 20 s + 释然 10 s 的 30 s 集，释然段不足 15 s 并入前段，得到一段 tension_low", () => {
    const shots = [...scene("a", "A", 0, 4, "压迫"), ...scene("b", "B", 20_000, 2, "释然")];
    const plan = planMusic({ projectId: "p", episodeKey: "e1", shots, library });
    expect(plan.segments).toHaveLength(1);
    expect(plan.segments[0]).toMatchObject({
      bucket: "music.tension_low",
      startMs: 0,
      endMs: 30_000,
      entryId: "t_low",
    });
  });

  it("场景内取按时长占比最大的桶；相邻同桶的场景段合并", () => {
    const shots = [
      shot("a0", 0, "压迫", { sceneKey: "A", durationMs: 5000 }),
      shot("a1", 5000, "紧张", { sceneKey: "A", durationMs: 10_000 }),
      shot("b0", 15_000, "紧张", { sceneKey: "B", durationMs: 20_000 }),
    ];
    const plan = planMusic({ projectId: "p", episodeKey: "e1", shots, library });
    expect(plan.segments.map((s) => [s.bucket, s.startMs, s.endMs])).toEqual([
      ["music.suspense", 0, 35_000],
    ]);
  });

  it("两个都不短的相邻不同桶段保留，段间 2 s 交叉淡化，首段淡入 1.5 s、末段淡出 2 s", () => {
    const shots = [...scene("a", "A", 0, 4, "压迫"), ...scene("b", "B", 20_000, 4, "紧张")];
    const segs = planMusic({ projectId: "p", episodeKey: "e1", shots, library }).segments;
    expect(segs.map((s) => [s.bucket, s.startMs, s.endMs])).toEqual([
      ["music.tension_low", 0, 20_000],
      ["music.suspense", 20_000, 40_000],
    ]);
    expect(segs.map((s) => [s.fadeInMs, s.fadeOutMs])).toEqual([
      [1500, 2000],
      [2000, 2000],
    ]);
  });

  it("开头的短段并入后一段，段桶取后段", () => {
    const shots = [...scene("a", "A", 0, 2, "释然"), ...scene("b", "B", 10_000, 4, "压迫")];
    const segs = planMusic({ projectId: "p", episodeKey: "e1", shots, library }).segments;
    expect(segs.map((s) => [s.bucket, s.startMs, s.endMs])).toEqual([
      ["music.tension_low", 0, 30_000],
    ]);
  });

  it("未归类的情绪继承相邻镜头的桶（先继承前一镜，开头的继承后一镜）", () => {
    const shots = [
      shot("a", 0, "时间跳转"),
      shot("b", 5000, "冷静克制"),
      shot("c", 10_000, "游戏开始"),
    ];
    const plan = planMusic({ projectId: "p", episodeKey: "e1", shots, library });
    expect(plan.segments.map((s) => s.bucket)).toEqual(["music.cold_calm"]);
  });

  it("B-419-sting：集末最后一镜叠 hook_sting，落在镜头末尾（不早于镜头起点）", () => {
    const shots = scene("a", "A", 0, 8, "压迫");
    const plan = planMusic({ projectId: "p", episodeKey: "e1", shots, library });
    expect(plan.sting).toMatchObject({ entryId: "sting", atMs: 37_000, durationMs: 3000 });
    const noSting = planMusic(
      { projectId: "p", episodeKey: "e1", shots, library },
      { stingEnabled: false },
    );
    expect(noSting.sting).toBeNull();
  });

  it("B-419-off：用户关闭该集配乐时没有 music stem，也没有钩子", () => {
    const plan = planMusic({
      projectId: "p",
      episodeKey: "e1",
      shots: scene("a", "A", 0, 8, "压迫"),
      library,
      enabled: false,
    });
    expect(plan).toEqual({ segments: [], sting: null, warnings: [] });
  });

  it("无对白的段配乐 +3 dB，有对白的段 0 dB（侧链压低交给混音图）", () => {
    const shots = [
      ...scene("a", "A", 0, 4, "压迫").map((s) => ({ ...s, hasDialogue: false })),
      ...scene("b", "B", 20_000, 4, "紧张"),
    ];
    const segs = planMusic({ projectId: "p", episodeKey: "e1", shots, library }).segments;
    expect(segs.map((s) => s.gainDb)).toEqual([3, 0]);
  });

  it("曲目短于段长时：可循环则标 loop，不可循环则给 music_too_short 警示", () => {
    const shots = scene("a", "A", 0, 8, "压迫");
    const loopable = planMusic({
      projectId: "p",
      episodeKey: "e1",
      shots,
      library: [track("short", "music.tension_low", { durationMs: 20_000 })],
    });
    expect(loopable.segments[0]).toMatchObject({ loop: true });
    const fixed = planMusic({
      projectId: "p",
      episodeKey: "e1",
      shots,
      library: [track("short", "music.tension_low", { durationMs: 20_000, loopable: false })],
    });
    expect(fixed.segments[0]?.loop).toBe(false);
    expect(fixed.warnings).toContainEqual({ code: "music_too_short", bucket: "music.tension_low" });
    expect(planMusic({ projectId: "p", episodeKey: "e1", shots, library }).segments[0]?.loop).toBe(
      false,
    );
  });

  it("库里没有该桶的曲目时 entryId 为 null 并给 music_missing；钩子缺失同理", () => {
    const plan = planMusic({
      projectId: "p",
      episodeKey: "e1",
      shots: scene("a", "A", 0, 8, "压迫"),
      library: [],
    });
    expect(plan.segments[0]?.entryId).toBeNull();
    expect(plan.sting).toBeNull();
    expect(plan.warnings).toEqual([
      { code: "music_missing", bucket: "music.tension_low" },
      { code: "music_missing", bucket: "music.hook_sting" },
    ]);
  });

  it("选曲确定可复现；已听审通过的优先，被拒绝的不选；用户可指定整集曲目", () => {
    const pool = [
      track("m1", "music.tension_low", { listeningReview: "approved" }),
      track("m2", "music.tension_low", { listeningReview: "approved" }),
      track("m3", "music.tension_low"),
      track("m4", "music.tension_low", { listeningReview: "rejected" }),
    ];
    const shots = scene("a", "A", 0, 8, "压迫");
    const pick = (projectId: string, overrideEntryId?: string) =>
      planMusic({ projectId, episodeKey: "e1", shots, library: pool, overrideEntryId }).segments[0]
        ?.entryId;
    expect(pick("p")).toBe(pick("p"));
    const picks = new Set(["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"].map((p) => pick(p)));
    expect([...picks].every((id) => id === "m1" || id === "m2")).toBe(true);
    expect(picks.size).toBe(2);
    expect(pick("p", "m3")).toBe("m3");
    expect(pick("p", "m4")).not.toBe("m4");
  });

  it("没有镜头时返回空计划", () => {
    expect(planMusic({ projectId: "p", episodeKey: "e1", shots: [], library })).toEqual({
      segments: [],
      sting: null,
      warnings: [],
    });
  });
});
