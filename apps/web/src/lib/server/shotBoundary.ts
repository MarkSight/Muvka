/**
 * 拉片的镜头切分、节奏统计与台词归属纯函数：输入场景评分候选与识别台词行，输出确定性的镜头区间。
 *
 * 数据流：拉片 worker 扫描各段得到 `SceneCandidate[]` → {@link detectShotBoundaries} 得镜头 →
 * {@link assignLinesToShots} 把台词落到镜头 → {@link rhythmStats} 给报告头部的节奏统计。
 * 不变量：全部为纯函数，不触盘、不读时钟；同输入同输出，与候选 / 台词行的输入顺序无关；
 * 每镜不短于 `minShotMs`（整片本身更短的单镜除外）。
 * 单位：时间一律 ms。
 * 设计来源：docs/designs/2026-11-05-拉片与语音识别.md（D-802 / D-805 / D-811）。
 */

import type { SceneCandidate } from "./ffmpeg";

/** 切分出的镜头；首镜 `cutScore` 为 null（片头不是切点），其余为起点切点的场景变化评分。 */
export interface DetectedShot {
  index: number;
  startMs: number;
  endMs: number;
  cutScore: number | null;
}

/**
 * 由场景评分候选切分镜头。
 * 1. 同一时间戳只留最高分；只保留评分 ≥ 阈值且离片头 / 片尾都不少于最短镜头的候选；
 * 2. 按时间升序，相邻间隔 < 最短镜头的归一簇，簇内取最高分（同分取最早）；
 *    簇间间隔 ≥ 最短镜头，所以任意两个被选切点间隔也 ≥ 最短镜头；
 * 3. `[0, ...切点, durationMs]` 两两成镜。无切点或片长不足一个最短镜头时整片一镜。
 */
export function detectShotBoundaries(input: {
  candidates: readonly SceneCandidate[];
  durationMs: number;
  threshold: number;
  minShotMs: number;
}): DetectedShot[] {
  const { durationMs, threshold, minShotMs } = input;
  const best = new Map<number, number>();
  if (durationMs >= minShotMs) {
    for (const candidate of input.candidates) {
      if (candidate.score < threshold) continue;
      if (candidate.ptsMs < minShotMs || candidate.ptsMs > durationMs - minShotMs) continue;
      const previous = best.get(candidate.ptsMs);
      if (previous === undefined || candidate.score > previous) {
        best.set(candidate.ptsMs, candidate.score);
      }
    }
  }
  const sorted = [...best.entries()].sort((a, b) => a[0] - b[0]);

  const cuts: Array<{ ptsMs: number; score: number }> = [];
  let cluster: Array<[number, number]> = [];
  const flush = (): void => {
    if (cluster.length === 0) return;
    // 簇内已按时间升序，严格大于才替换，所以同分保留最早者。
    let pick = cluster[0] as [number, number];
    for (const entry of cluster) if (entry[1] > pick[1]) pick = entry;
    cuts.push({ ptsMs: pick[0], score: pick[1] });
    cluster = [];
  };
  for (const entry of sorted) {
    const last = cluster[cluster.length - 1];
    if (last && entry[0] - last[0] >= minShotMs) flush();
    cluster.push(entry);
  }
  flush();

  const bounds = [0, ...cuts.map((cut) => cut.ptsMs), durationMs];
  const shots: DetectedShot[] = [];
  for (let index = 0; index < bounds.length - 1; index += 1) {
    shots.push({
      index,
      startMs: bounds[index] as number,
      endMs: bounds[index + 1] as number,
      cutScore: index === 0 ? null : (cuts[index - 1]?.score ?? null),
    });
  }
  return shots;
}

/** 节奏统计的输入镜头：视觉字段只在逐镜视觉说明完成后才有。 */
export interface RhythmShotInput {
  startMs: number;
  endMs: number;
  visionState?: string;
  shotSize?: string;
  cameraMovement?: string;
}

/** 整段节奏统计；直方图在没有任何可统计的视觉结果时省略。 */
export interface RhythmStats {
  shotCount: number;
  meanShotMs: number;
  medianShotMs: number;
  minShotMs: number;
  maxShotMs: number;
  cutsPerMinute: number;
  shotSizeHistogram?: Record<string, number>;
  movementHistogram?: Record<string, number>;
}

/**
 * 节奏统计：平均 / 中位 / 最短 / 最长镜头时长，每分钟切数 =（镜头数 - 1）/ 总分钟数。
 * 直方图只统计视觉 `done` 且取值不是 `uncertain` 的镜头，避免把未判定当成一种景别。
 */
export function rhythmStats(shots: readonly RhythmShotInput[]): RhythmStats {
  const durations = shots.map((shot) => shot.endMs - shot.startMs).sort((a, b) => a - b);
  const count = durations.length;
  if (count === 0) {
    return {
      shotCount: 0,
      meanShotMs: 0,
      medianShotMs: 0,
      minShotMs: 0,
      maxShotMs: 0,
      cutsPerMinute: 0,
    };
  }
  const total = durations.reduce((sum, value) => sum + value, 0);
  const middle = Math.floor(count / 2);
  const median =
    count % 2 === 1
      ? (durations[middle] as number)
      : ((durations[middle - 1] as number) + (durations[middle] as number)) / 2;

  const sizes: Record<string, number> = {};
  const movements: Record<string, number> = {};
  for (const shot of shots) {
    if (shot.visionState !== "done") continue;
    if (shot.shotSize && shot.shotSize !== "uncertain") {
      sizes[shot.shotSize] = (sizes[shot.shotSize] ?? 0) + 1;
    }
    if (shot.cameraMovement && shot.cameraMovement !== "uncertain") {
      movements[shot.cameraMovement] = (movements[shot.cameraMovement] ?? 0) + 1;
    }
  }
  const stats: RhythmStats = {
    shotCount: count,
    meanShotMs: total / count,
    medianShotMs: median,
    minShotMs: durations[0] as number,
    maxShotMs: durations[count - 1] as number,
    cutsPerMinute: total > 0 ? (count - 1) / (total / 60_000) : 0,
  };
  if (Object.keys(sizes).length > 0) stats.shotSizeHistogram = sizes;
  if (Object.keys(movements).length > 0) stats.movementHistogram = movements;
  return stats;
}

/**
 * 把台词行归属到镜头：每行归给与之重叠时长最大的镜头，并列取较早镜头；零长度行归属其起点所在镜头；
 * 完全落在片尾之后（或与任何镜头都不重叠）的行丢弃。返回数组与 `shots` 同序，每镜内的行按开始时间排序。
 */
export function assignLinesToShots<L extends { startMs: number; endMs: number }>(
  lines: readonly L[],
  shots: readonly { startMs: number; endMs: number }[],
): L[][] {
  const result: L[][] = shots.map(() => []);
  const sorted = [...lines].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  for (const line of sorted) {
    let bestIndex = -1;
    let bestOverlap = 0;
    for (let index = 0; index < shots.length; index += 1) {
      const shot = shots[index] as { startMs: number; endMs: number };
      const overlap = Math.min(line.endMs, shot.endMs) - Math.max(line.startMs, shot.startMs);
      if (line.endMs <= line.startMs) {
        if (line.startMs >= shot.startMs && line.startMs < shot.endMs) {
          bestIndex = index;
          break;
        }
      } else if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestIndex = index;
      }
    }
    if (bestIndex >= 0) result[bestIndex]?.push(line);
  }
  return result;
}
