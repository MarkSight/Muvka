/**
 * 三层混音的真实 ffmpeg 实测（D-309）：用合成 sine / 噪声 stem 走 `buildCompositeFfmpegArgs`，
 * 再用 `ebur128=peak=true` 量成片响度与真峰值。
 *
 * 为何单独成文件：`ffmpeg.test.ts` 全部是纯参数断言，这里需要本机真有 ffmpeg；没有时整组跳过，
 * 不让无 ffmpeg 的机器红。期望值来自设计稿 D-309：总线 -14 LUFS、真峰值上限 -1.5 dBTP。
 * 响度容差 ±1.5 LU：单遍 loudnorm 对稀疏短促的人声会略低于目标（样例实测约 -14.6～-14.9 LUFS）。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildCompositeFfmpegArgs } from "./ffmpeg";

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = mkdtempSync(join(tmpdir(), "mix-loudness-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function ffmpeg(args: string[]): string {
  return execFileSync("ffmpeg", ["-hide_banner", "-nostats", "-v", "error", "-y", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function measure(file: string): { lufs: number; truePeak: number } {
  const result = spawnSync(
    "ffmpeg",
    ["-hide_banner", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  return parseEbur128(result.stderr);
}

function parseEbur128(log: string): { lufs: number; truePeak: number } {
  const summary = log.slice(log.lastIndexOf("Summary:"));
  const lufs = /I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1];
  const peak = /Peak:\s+(-?[\d.]+) dBFS/.exec(summary)?.[1];
  if (lufs === undefined || peak === undefined) throw new Error("ebur128_unparsed");
  return { lufs: Number(lufs), truePeak: Number(peak) };
}

describe.skipIf(!hasFfmpeg())("三层混音实测响度与真峰值（真实 ffmpeg）", () => {
  it("人声 + 环境 + 配乐混音后：约 -14 LUFS，真峰值不超过 -1.5 dBTP", () => {
    const segment = join(dir, "seg.mp4");
    const dialogue = join(dir, "dlg.wav");
    const ambient = join(dir, "amb.wav");
    const music = join(dir, "mus.wav");
    const output = join(dir, "out.mp4");
    // 底层片段：6 秒黑场 + 满幅 100 Hz 音（模拟「模型原声过热」），人声用 0.3 s 满幅突发制造高峰值因数。
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:d=6",
      "-f",
      "lavfi",
      "-i",
      "sine=f=100:d=6",
      "-shortest",
      "-ar",
      "48000",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      segment,
    ]);
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "sine=f=300:d=6,volume='if(lt(mod(t,1.5),0.3),0.99,0)':eval=frame",
      "-ar",
      "48000",
      "-ac",
      "1",
      dialogue,
    ]);
    ffmpeg(["-f", "lavfi", "-i", "anoisesrc=d=6:c=pink:a=0.8", "-ar", "48000", ambient]);
    ffmpeg(["-f", "lavfi", "-i", "sine=f=220:d=6,volume=0.9", "-ar", "48000", music]);

    ffmpeg(
      buildCompositeFfmpegArgs({
        segments: [{ path: segment, kind: "cg" }],
        stems: { dialogue, ambient, music },
        outputPath: output,
      }),
    );

    const { lufs, truePeak } = measure(output);
    expect(lufs).toBeGreaterThan(-15.5);
    expect(lufs).toBeLessThan(-12.5);
    expect(truePeak).toBeLessThanOrEqual(-1.5);
  });
});
