/**
 * 镜头切分、节奏统计与台词归属纯函数的契约测试。设计来源：D-802 / D-805 / D-811。
 * 断言对象是确定性输出：同输入同输出、输入顺序无关、每镜不短于最短镜头。
 */
import { describe, expect, it } from "vitest";
import { assignLinesToShots, detectShotBoundaries, rhythmStats } from "./shotBoundary";

const MIN_SHOT_MS = 500;

function detect(candidates: Array<[number, number]>, durationMs = 10_000, threshold = 0.3) {
  return detectShotBoundaries({
    candidates: candidates.map(([ptsMs, score]) => ({ ptsMs, score })),
    durationMs,
    threshold,
    minShotMs: MIN_SHOT_MS,
  });
}

describe("detectShotBoundaries", () => {
  it("低于阈值的候选不成切点", () => {
    const shots = detect([
      [2000, 0.29],
      [5000, 0.3],
    ]);
    expect(shots.map((shot) => [shot.startMs, shot.endMs])).toEqual([
      [0, 5000],
      [5000, 10_000],
    ]);
    expect(shots.map((shot) => shot.cutScore)).toEqual([null, 0.3]);
    expect(shots.map((shot) => shot.index)).toEqual([0, 1]);
  });

  it("簇内取最高分，同分取最早", () => {
    const shots = detect([
      [3500, 0.6],
      [3700, 0.9],
      [3800, 0.5],
    ]);
    expect(shots.map((shot) => shot.startMs)).toEqual([0, 3700]);
    const tie = detect([
      [4000, 0.7],
      [4300, 0.7],
    ]);
    expect(tie.map((shot) => shot.startMs)).toEqual([0, 4000]);
  });

  it("同一时间戳去重并保留最高分", () => {
    const shots = detect([
      [2000, 0.4],
      [2000, 0.8],
    ]);
    expect(shots[1]?.cutScore).toBe(0.8);
    expect(shots).toHaveLength(2);
  });

  it("每镜不短于最短镜头，离片头片尾不足最短镜头的切点丢弃", () => {
    const shots = detect([
      [300, 0.9],
      [2000, 0.8],
      [2400, 0.95],
      [9800, 0.9],
    ]);
    // 300 离片头不足 500、9800 离片尾不足 500 都丢；2000 与 2400 同簇取 2400。
    expect(shots.map((shot) => shot.startMs)).toEqual([0, 2400]);
    for (const shot of shots) expect(shot.endMs - shot.startMs).toBeGreaterThanOrEqual(MIN_SHOT_MS);
  });

  it("输入乱序结果不变", () => {
    const ordered: Array<[number, number]> = [
      [1000, 0.5],
      [3000, 0.6],
      [3200, 0.4],
      [7000, 0.9],
    ];
    const shuffled = [ordered[3], ordered[1], ordered[0], ordered[2]] as Array<[number, number]>;
    expect(detect(shuffled)).toEqual(detect(ordered));
  });

  it("短于最短镜头的片子是一镜，无切点也是一镜", () => {
    expect(detect([[100, 0.9]], 400)).toEqual([
      { index: 0, startMs: 0, endMs: 400, cutScore: null },
    ]);
    expect(detect([], 8000)).toEqual([{ index: 0, startMs: 0, endMs: 8000, cutScore: null }]);
  });
});

describe("rhythmStats", () => {
  const shots = [
    { startMs: 0, endMs: 2000 },
    { startMs: 2000, endMs: 3000 },
    { startMs: 3000, endMs: 9000 },
    { startMs: 9000, endMs: 12_000 },
  ];

  it("平均、中位与每分钟切数按规格计算", () => {
    const stats = rhythmStats(shots);
    expect(stats).toMatchObject({
      shotCount: 4,
      meanShotMs: 3000,
      medianShotMs: 2500,
      minShotMs: 1000,
      maxShotMs: 6000,
    });
    // 3 个切点 / 12 s = 15 个每分钟。
    expect(stats.cutsPerMinute).toBe(15);
  });

  it("奇数镜头取中间值，单镜每分钟切数为 0", () => {
    expect(rhythmStats(shots.slice(0, 3)).medianShotMs).toBe(2000);
    expect(rhythmStats([{ startMs: 0, endMs: 5000 }]).cutsPerMinute).toBe(0);
  });

  it("直方图只统计视觉完成且非 uncertain 的镜头", () => {
    const stats = rhythmStats([
      {
        startMs: 0,
        endMs: 1000,
        visionState: "done",
        shotSize: "close_up",
        cameraMovement: "static",
      },
      {
        startMs: 1000,
        endMs: 2000,
        visionState: "done",
        shotSize: "close_up",
        cameraMovement: "uncertain",
      },
      {
        startMs: 2000,
        endMs: 3000,
        visionState: "failed",
        shotSize: "wide",
        cameraMovement: "pan",
      },
      {
        startMs: 3000,
        endMs: 4000,
        visionState: "done",
        shotSize: "uncertain",
        cameraMovement: "pan",
      },
    ]);
    expect(stats.shotSizeHistogram).toEqual({ close_up: 2 });
    expect(stats.movementHistogram).toEqual({ static: 1, pan: 1 });
  });

  it("没有任何视觉结果时不带直方图", () => {
    const stats = rhythmStats(shots);
    expect(stats.shotSizeHistogram).toBeUndefined();
    expect(stats.movementHistogram).toBeUndefined();
  });
});

describe("assignLinesToShots", () => {
  const shots = [
    { index: 0, startMs: 0, endMs: 2000 },
    { index: 1, startMs: 2000, endMs: 4000 },
  ];

  it("按最大重叠归属镜头", () => {
    const lines = [
      { startMs: 1500, endMs: 3000, text: "跨镜，后镜重叠更长" },
      { startMs: 100, endMs: 900, text: "完全在前镜" },
    ];
    const result = assignLinesToShots(lines, shots);
    expect(result[0]?.map((line) => line.text)).toEqual(["完全在前镜"]);
    expect(result[1]?.map((line) => line.text)).toEqual(["跨镜，后镜重叠更长"]);
  });

  it("重叠并列取较早镜头", () => {
    const result = assignLinesToShots([{ startMs: 1000, endMs: 3000, text: "对半" }], shots);
    expect(result[0]).toHaveLength(1);
    expect(result[1]).toHaveLength(0);
  });

  it("完全落在片尾之后的行丢弃，零长度行归属其所在镜头", () => {
    const result = assignLinesToShots(
      [
        { startMs: 5000, endMs: 6000, text: "片尾之后" },
        { startMs: 2500, endMs: 2500, text: "零长度" },
      ],
      shots,
    );
    expect(result[0]).toHaveLength(0);
    expect(result[1]?.map((line) => line.text)).toEqual(["零长度"]);
  });

  it("同一镜头内的行按开始时间排序", () => {
    const result = assignLinesToShots(
      [
        { startMs: 1200, endMs: 1500, text: "b" },
        { startMs: 100, endMs: 400, text: "a" },
      ],
      shots,
    );
    expect(result[0]?.map((line) => line.text)).toEqual(["a", "b"]);
  });
});
