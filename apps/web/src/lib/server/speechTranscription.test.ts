/**
 * 识别执行核心（D-810）：分块规划是纯函数；规整走注入的命令执行器与真实本地媒体处理各一组；
 * 调用走注入的 fetch，不访问真实识别服务。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PROVIDERS } from "@muvka/providers";
import type { ProviderDef } from "@muvka/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearFfmpegProbeCache, detectFfmpeg, runFfmpeg } from "./ffmpeg";
import {
  TRANSCRIPTION_REQUEST_TIMEOUT_MS,
  TRANSCRIPTION_SEGMENTED_CHUNK_MS,
  TRANSCRIPTION_TEXT_CHUNK_MS,
  normalizeAudioChunk,
  planTranscriptionChunks,
  transcribeChunk,
} from "./speechTranscription";
import type { ResolvedJobProvider } from "./workers";

describe("planTranscriptionChunks", () => {
  const contiguous = (chunks: Array<{ startMs: number; endMs: number }>, durationMs: number) => {
    let cursor = 0;
    for (const chunk of chunks) {
      expect(chunk.startMs).toBe(cursor);
      expect(chunk.endMs).toBeGreaterThan(chunk.startMs);
      cursor = chunk.endMs;
    }
    expect(cursor).toBe(durationMs);
  };

  it("segments shape: fixed 300 s chunks, last one partial, indexes in order", () => {
    const plan = planTranscriptionChunks({ durationMs: 650_000, responseShape: "segments" });
    expect(plan.map((chunk) => chunk.index)).toEqual([0, 1, 2]);
    expect(plan.map((chunk) => chunk.endMs - chunk.startMs)).toEqual([300_000, 300_000, 50_000]);
    contiguous(plan, 650_000);
    // 境界值：恰好整块时不多出空块。
    expect(
      planTranscriptionChunks({
        durationMs: TRANSCRIPTION_SEGMENTED_CHUNK_MS,
        responseShape: "segments",
      }),
    ).toHaveLength(1);
  });

  it("segments shape ignores shot boundaries", () => {
    const plan = planTranscriptionChunks({
      durationMs: 100_000,
      responseShape: "segments",
      shotBoundariesMs: [10_000, 50_000],
    });
    expect(plan).toEqual([{ index: 0, startMs: 0, endMs: 100_000 }]);
  });

  it("text shape without boundaries: fixed 30 s chunks", () => {
    const plan = planTranscriptionChunks({ durationMs: 75_000, responseShape: "text" });
    expect(plan.map((chunk) => chunk.endMs - chunk.startMs)).toEqual([30_000, 30_000, 15_000]);
    contiguous(plan, 75_000);
  });

  it("text shape with boundaries: aggregates whole shots up to 30 s, never splitting a short shot", () => {
    // 镜头区间：0-8, 8-20, 20-28, 28-40, 40-46（秒）→ 聚合：0-28 | 28-46。
    const plan = planTranscriptionChunks({
      durationMs: 46_000,
      responseShape: "text",
      shotBoundariesMs: [8_000, 20_000, 28_000, 40_000],
    });
    expect(plan.map((chunk) => [chunk.startMs, chunk.endMs])).toEqual([
      [0, 28_000],
      [28_000, 46_000],
    ]);
    contiguous(plan, 46_000);
  });

  it("text shape: a shot longer than 30 s is cut at 30 s multiples; boundaries are sanitized", () => {
    const plan = planTranscriptionChunks({
      durationMs: 100_000,
      responseShape: "text",
      // 乱序、重复、越界与 0 都应被清洗；剩下的切点只有 70 s。
      shotBoundariesMs: [70_000, 0, 70_000, 100_000, 120_000, -5],
    });
    expect(plan.map((chunk) => [chunk.startMs, chunk.endMs])).toEqual([
      [0, 30_000],
      [30_000, 60_000],
      [60_000, 70_000],
      [70_000, 100_000],
    ]);
    for (const chunk of plan) {
      expect(chunk.endMs - chunk.startMs).toBeLessThanOrEqual(TRANSCRIPTION_TEXT_CHUNK_MS);
    }
  });

  it("returns no chunks for an empty or invalid duration", () => {
    expect(planTranscriptionChunks({ durationMs: 0, responseShape: "text" })).toEqual([]);
    expect(planTranscriptionChunks({ durationMs: -1, responseShape: "segments" })).toEqual([]);
    expect(planTranscriptionChunks({ durationMs: Number.NaN, responseShape: "segments" })).toEqual(
      [],
    );
  });

  it("request timeout is the 300 s upper bound", () => {
    expect(TRANSCRIPTION_REQUEST_TIMEOUT_MS).toBe(300_000);
  });
});

describe("normalizeAudioChunk", () => {
  let dir = "";
  beforeAll(() => {
    const root = process.env.CALLIOPE_TEMP_ROOT ?? tmpdir();
    mkdirSync(root, { recursive: true });
    dir = mkdtempSync(join(root, "speech-norm-"));
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    clearFfmpegProbeCache();
  });

  const chunk = { index: 2, startMs: 1500, endMs: 4000 };

  it("writes through a .part file and renames it once non-empty, passing the 16 kHz mono args", async () => {
    const calls: string[][] = [];
    const out = join(dir, "fake-ok.wav");
    const bytes = await normalizeAudioChunk({
      sourcePath: "/media/ref.mp4",
      chunk,
      outputPath: out,
      runCommand: async (command, args) => {
        if (args[0] === "-version") return { stdout: "ffmpeg version 7.0" };
        calls.push([command, ...args]);
        writeFileSync(args[args.length - 1] as string, Buffer.alloc(1234, 1));
        return {};
      },
    });
    expect(bytes).toBe(1234);
    expect(existsSync(out)).toBe(true);
    expect(existsSync(`${out}.part`)).toBe(false);
    const args = calls[0] ?? [];
    expect(args[0]).toBe("ffmpeg");
    expect(args).toEqual(expect.arrayContaining(["-ar", "16000", "-ac", "1", "-f", "wav"]));
    expect(args[args.length - 1]).toBe(`${out}.part`);
    expect(args.join(" ")).toContain("-ss 1.500");
    expect(args.join(" ")).toContain("-t 2.500");
  });

  it("fails and leaves no output when the media tool wrote nothing", async () => {
    const out = join(dir, "fake-empty.wav");
    await expect(
      normalizeAudioChunk({
        sourcePath: "/media/ref.mp4",
        chunk,
        outputPath: out,
        runCommand: async (_command, args) => {
          if (args[0] === "-version") return { stdout: "ffmpeg version 7.0" };
          writeFileSync(args[args.length - 1] as string, Buffer.alloc(0));
          return {};
        },
      }),
    ).rejects.toThrow(/transcription_chunk_empty/);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(`${out}.part`)).toBe(false);
  });

  it("with a real local media tool: cuts [start,end) into 16 kHz mono 16-bit wav", async (context) => {
    clearFfmpegProbeCache();
    if (!(await detectFfmpeg()).available) return context.skip();
    const source = join(dir, "tone.wav");
    await runFfmpeg([
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=3",
      source,
    ]);
    const out = join(dir, "real-chunk.wav");
    const bytes = await normalizeAudioChunk({
      sourcePath: source,
      chunk: { index: 0, startMs: 500, endMs: 1500 },
      outputPath: out,
    });
    // 1 s × 16000 样本 × 2 字节 + 44 字节头。
    expect(Math.abs(bytes - (32_000 + 44))).toBeLessThan(400);
    expect(statSync(out).size).toBe(bytes);
  });
});

describe("transcribeChunk", () => {
  let dir = "";
  let wav = "";
  beforeAll(() => {
    const root = process.env.CALLIOPE_TEMP_ROOT ?? tmpdir();
    mkdirSync(root, { recursive: true });
    dir = mkdtempSync(join(root, "speech-call-"));
    wav = join(dir, "chunk.wav");
    writeFileSync(wav, Buffer.from([1, 2, 3, 4]));
  });
  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const builtin = BUILTIN_PROVIDERS.find(
    (def) => def.id === "generic-transcription",
  ) as ProviderDef;
  function resolved(responseShape: "segments" | "text"): ResolvedJobProvider {
    return {
      def: {
        ...builtin,
        models: [
          { kind: "transcription", name: "T", modelName: "asr-1", responseShape, languages: [] },
        ],
      } as ProviderDef,
      config: {
        id: "pcf_1",
        providerId: "generic-transcription",
        enabled: true,
        concurrency: null,
        rateLimitPerMin: null,
        inputValues: { baseUrl: "http://127.0.0.1:9000/v1" },
        enabledModels: [],
        lastTestAt: null,
        lastTestOk: null,
      },
      modelName: "asr-1",
    } as unknown as ResolvedJobProvider;
  }
  const respond = (body: unknown): typeof fetch =>
    (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
  const chunk = { index: 3, startMs: 600_000, endMs: 900_000 };

  it("adds the chunk offset to segment times and drops lines outside the chunk", async () => {
    const result = await transcribeChunk({
      resolved: resolved("segments"),
      wavPath: wav,
      chunk,
      deps: {
        fetchImpl: respond({
          text: "a b",
          segments: [
            { start: 0, end: 2.5, text: "a" },
            { start: 299, end: 301, text: "b" },
            { start: 400, end: 410, text: "outside" },
          ],
        }),
      },
    });
    expect(result).toEqual({
      index: 3,
      startMs: 600_000,
      endMs: 900_000,
      done: true,
      lines: [
        { startMs: 600_000, endMs: 602_500, text: "a" },
        { startMs: 899_000, endMs: 900_000, text: "b" },
      ],
    });
  });

  it("puts the whole chunk on one line when there are no usable segments", async () => {
    const text = await transcribeChunk({
      resolved: resolved("text"),
      wavPath: wav,
      chunk,
      deps: { fetchImpl: respond({ text: "  whole chunk text  " }) },
    });
    expect(text.lines).toEqual([{ startMs: 600_000, endMs: 900_000, text: "whole chunk text" }]);

    const fallback = await transcribeChunk({
      resolved: resolved("segments"),
      wavPath: wav,
      chunk,
      deps: { fetchImpl: respond({ text: "no segments here", segments: [] }) },
    });
    expect(fallback.lines).toEqual([
      { startMs: 600_000, endMs: 900_000, text: "no segments here" },
    ]);
  });

  it("returns an empty line list for blank text and still marks the chunk done", async () => {
    const result = await transcribeChunk({
      resolved: resolved("text"),
      wavPath: wav,
      chunk,
      deps: { fetchImpl: respond({ text: "   " }) },
    });
    expect(result).toMatchObject({ index: 3, done: true, lines: [] });
  });

  it("sends wav bytes with the resolved model and forwards the caller's abort", async () => {
    let seenModel: FormDataEntryValue | null = null;
    let seenSize = 0;
    await transcribeChunk({
      resolved: resolved("text"),
      wavPath: wav,
      chunk,
      deps: {
        fetchImpl: (async (_url: string, init: RequestInit) => {
          const form = init.body as FormData;
          seenModel = form.get("model");
          seenSize = (form.get("file") as File).size;
          return new Response(JSON.stringify({ text: "x" }), { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(seenModel).toBe("asr-1");
    expect(seenSize).toBe(4);

    const controller = new AbortController();
    const pending = transcribeChunk({
      resolved: resolved("text"),
      wavPath: wav,
      chunk,
      signal: controller.signal,
      deps: {
        fetchImpl: ((_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          })) as typeof fetch,
      },
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("turns an oversize response into a retryable response_invalid failure", async () => {
    const huge = new Response("x".repeat(5 * 1024 * 1024), { status: 200 });
    await expect(
      transcribeChunk({
        resolved: resolved("text"),
        wavPath: wav,
        chunk,
        deps: { fetchImpl: (async () => huge) as typeof fetch },
      }),
    ).rejects.toMatchObject({ code: "transcription_response_invalid" });
  });
});
