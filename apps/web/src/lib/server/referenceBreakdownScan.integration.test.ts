/**
 * 拉片场景扫描的集成用例：用本机媒体工具合成固定测试片（不入库二进制），跑真实的场景评分采集与切分。
 * 宿主没有媒体工具时按能力探测跳过，算法由 shotBoundary.test.ts 与录制的元数据样本解析用例等价覆盖。
 *
 * 测试片（25 fps，320x240）：0–2.00 s 纯红 → 2.00–3.50 s 纯蓝 → 3.50–3.70 s 闪白 →
 * 3.70–6.00 s 纯绿 → 6.00–8.00 s 由绿渐暗（无硬切）→ 8.00–10.00 s 纯黄。
 * 期望（threshold 0.3、minShotMs 500）：恰好 3 个切点，2000 ± 50 ms、[3450, 3750] ms（闪白两切归一簇）、
 * 8000 ± 50 ms；容差 50 ms = 25 fps 一帧（40 ms）加取整余量。设计来源：D-802。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  SCENE_PREFILTER,
  type SceneCandidate,
  clearFfmpegProbeCache,
  detectFfmpeg,
  runFfmpeg,
  scanSceneScores,
} from "./ffmpeg";
import { detectShotBoundaries } from "./shotBoundary";

const FILM_DURATION_MS = 10_000;
const PREROLL_MS = 500;

let workDir = "";
let filmPath = "";
let available = false;

function cutPoints(candidates: SceneCandidate[]): number[] {
  return detectShotBoundaries({
    candidates,
    durationMs: FILM_DURATION_MS,
    threshold: 0.3,
    minShotMs: 500,
  })
    .slice(1)
    .map((shot) => shot.startMs);
}

beforeAll(async () => {
  clearFfmpegProbeCache();
  available = (await detectFfmpeg()).available;
  if (!available) return;
  workDir = mkdtempSync(join(process.env.CALLIOPE_TEMP_ROOT ?? tmpdir(), "breakdown-scan-"));
  mkdirSync(workDir, { recursive: true });
  filmPath = join(workDir, "film.mp4");
  const size = "s=320x240:r=25";
  const graph = [
    `color=c=red:${size}:d=2.00[a]`,
    `color=c=blue:${size}:d=1.50[b]`,
    `color=c=white:${size}:d=0.20[c]`,
    `color=c=green:${size}:d=2.30[d]`,
    `color=c=green:${size}:d=2.00,fade=t=out:st=0:d=2[e]`,
    `color=c=yellow:${size}:d=2.00[f]`,
    "[a][b][c][d][e][f]concat=n=6:v=1:a=0[out]",
  ].join(";");
  await runFfmpeg([
    "-y",
    "-filter_complex",
    graph,
    "-map",
    "[out]",
    "-pix_fmt",
    "yuv420p",
    "-c:v",
    "libx264",
    filmPath,
  ]);
}, 60_000);

afterAll(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("拉片场景扫描（固定测试片）", () => {
  it("切出 3 个切点且时间点在容差内，渐暗段无切点", async (ctx) => {
    if (!available) return ctx.skip();
    const candidates = await scanSceneScores({
      sourcePath: filmPath,
      startMs: 0,
      endMs: FILM_DURATION_MS,
      prerollMs: PREROLL_MS,
      prefilter: SCENE_PREFILTER,
      workDir,
    });
    const cuts = cutPoints(candidates);
    expect(cuts).toHaveLength(3);
    expect(Math.abs((cuts[0] ?? 0) - 2000)).toBeLessThanOrEqual(50);
    expect(cuts[1]).toBeGreaterThanOrEqual(3450);
    expect(cuts[1]).toBeLessThanOrEqual(3750);
    expect(Math.abs((cuts[2] ?? 0) - 8000)).toBeLessThanOrEqual(50);
    expect(cuts.some((cut) => cut > 6000 && cut < 7900)).toBe(false);
  }, 60_000);

  it("按 2000 ms 分段与不分段结果相同", async (ctx) => {
    if (!available) return ctx.skip();
    const whole = await scanSceneScores({
      sourcePath: filmPath,
      startMs: 0,
      endMs: FILM_DURATION_MS,
      prerollMs: PREROLL_MS,
      prefilter: SCENE_PREFILTER,
      workDir,
    });
    const segmented: SceneCandidate[] = [];
    for (let startMs = 0; startMs < FILM_DURATION_MS; startMs += 2000) {
      segmented.push(
        ...(await scanSceneScores({
          sourcePath: filmPath,
          startMs,
          endMs: Math.min(FILM_DURATION_MS, startMs + 2000),
          prerollMs: PREROLL_MS,
          prefilter: SCENE_PREFILTER,
          workDir,
        })),
      );
    }
    expect(cutPoints(segmented)).toEqual(cutPoints(whole));
  }, 120_000);
});
