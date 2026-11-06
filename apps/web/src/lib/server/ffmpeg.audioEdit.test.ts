/**
 * 配音剪辑的本地媒体处理用例：参数构造是纯函数断言；真实渲染用例在宿主没有媒体工具时按能力探测跳过。
 * 设计来源：D-1217（样本精确剪辑图与变速）、D-1216（单声道 PCM 解码）。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildAudioEditFfmpegArgs,
  clearFfmpegProbeCache,
  decodeMonoPcm16,
  detectFfmpeg,
  runFfmpeg,
} from "./ffmpeg";

function filterGraph(args: string[]): string {
  const index = args.indexOf("-filter_complex");
  expect(index).toBeGreaterThanOrEqual(0);
  return args[index + 1] ?? "";
}

describe("buildAudioEditFfmpegArgs", () => {
  const base = {
    inputs: ["/data/a.wav", "/data/b.wav"],
    edgeFadeSamples: 240,
    outputPath: "/data/out.wav",
  };

  it("先重采样到 48 kHz，再按样本裁剪；每个输入各占一个 -i", () => {
    const args = buildAudioEditFfmpegArgs({
      ...base,
      segments: [{ kind: "clip", inputIndex: 1, startSample: 4800, endSample: 24_000 }],
      speedFactor: 1,
    });
    expect(args.filter((arg) => arg === "-i")).toHaveLength(2);
    const graph = filterGraph(args);
    expect(graph.indexOf("aresample=48000")).toBeGreaterThanOrEqual(0);
    expect(graph.indexOf("aresample=48000")).toBeLessThan(graph.indexOf("atrim=start_sample=4800"));
    expect(graph).toContain("[1:a:0]");
    expect(graph).toContain("atrim=start_sample=4800:end_sample=24000");
    expect(graph).toContain("afade=t=in:ns=240");
    expect(graph).toContain(`afade=t=out:start_sample=${24_000 - 4800 - 240}:ns=240`);
  });

  it("静音段用 anullsrc 按样本数生成，全部段 concat", () => {
    const args = buildAudioEditFfmpegArgs({
      ...base,
      segments: [
        { kind: "clip", inputIndex: 0, startSample: 0, endSample: 9600 },
        { kind: "silence", samples: 4800 },
      ],
      speedFactor: 1,
    });
    const graph = filterGraph(args);
    expect(graph).toContain("anullsrc=r=48000:cl=mono");
    expect(graph).toContain("atrim=end_sample=4800");
    expect(graph).toContain("concat=n=2:v=0:a=1");
  });

  it("倍率 1 不加变速滤镜；倍率不为 1 追加单级 atempo", () => {
    const segments = [{ kind: "clip", inputIndex: 0, startSample: 0, endSample: 9600 }] as const;
    expect(
      filterGraph(buildAudioEditFfmpegArgs({ ...base, segments, speedFactor: 1 })),
    ).not.toContain("atempo");
    expect(
      filterGraph(buildAudioEditFfmpegArgs({ ...base, segments, speedFactor: 1.25 })),
    ).toContain("atempo=1.25");
  });

  it("输出为 48 kHz 单声道 16-bit wav，不经 shell 拼接", () => {
    const args = buildAudioEditFfmpegArgs({
      ...base,
      segments: [{ kind: "silence", samples: 480 }],
      speedFactor: 1,
    });
    expect(args.slice(-7)).toEqual([
      "-c:a",
      "pcm_s16le",
      "-ar",
      "48000",
      "-ac",
      "1",
      "/data/out.wav",
    ]);
  });
});

describe("真实渲染与解码", () => {
  let dir = "";
  let source = "";
  let available = false;
  const sampleRate = 48_000;

  beforeAll(async () => {
    clearFfmpegProbeCache();
    available = (await detectFfmpeg()).available;
    if (!available) return;
    const root = process.env.CALLIOPE_TEMP_ROOT ?? tmpdir();
    mkdirSync(root, { recursive: true });
    dir = mkdtempSync(join(root, "audio-edit-"));
    source = join(dir, "tone.wav");
    await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=2",
      "-ac",
      "1",
      source,
    ]);
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function render(speedFactor: number): Promise<Int16Array> {
    const outputPath = join(dir, `out-${speedFactor}.wav`);
    const args = buildAudioEditFfmpegArgs({
      inputs: [source],
      segments: [
        { kind: "clip", inputIndex: 0, startSample: 9600, endSample: 57_600 },
        { kind: "silence", samples: 4800 },
      ],
      speedFactor,
      edgeFadeSamples: 240,
      outputPath,
    });
    await runFfmpeg(args);
    return decodeMonoPcm16(outputPath, { sampleRateHz: sampleRate, maxBytes: 10_000_000 });
  }

  it("倍率 1：输出样本数恰好等于各段样本数之和", async (context) => {
    if (!available) return context.skip();
    const pcm = await render(1);
    expect(pcm.length).toBe(48_000 + 4800);
  });

  it("倍率 1.25：输出样本数在 ±1% 内", async (context) => {
    if (!available) return context.skip();
    const pcm = await render(1.25);
    const expected = 52_800 / 1.25;
    expect(Math.abs(pcm.length - expected) / expected).toBeLessThan(0.01);
  });

  it("decodeMonoPcm16 超过 maxBytes 抛 audio_too_long", async (context) => {
    if (!available) return context.skip();
    await expect(
      decodeMonoPcm16(source, { sampleRateHz: 8000, maxBytes: 1000 }),
    ).rejects.toMatchObject({
      code: "audio_too_long",
    });
  });

  it("decodeMonoPcm16 按目标采样率重采样为 Int16", async (context) => {
    if (!available) return context.skip();
    const pcm = await decodeMonoPcm16(source, { sampleRateHz: 8000, maxBytes: 1_000_000 });
    expect(pcm).toBeInstanceOf(Int16Array);
    expect(Math.abs(pcm.length - 16_000)).toBeLessThan(160);
  });
});
