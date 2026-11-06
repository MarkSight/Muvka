/**
 * 识别执行核心（D-810）：拉片台词 worker 与语音输入路由共用。
 *
 * 数据通道：参考片 / 录音 → `normalizeAudioChunk`（本地媒体处理，输出 16 kHz 单声道 16-bit wav）
 * → `transcribeChunk`（识别传输，出站经 `providerPolicyFetch`，响应经有界读取器）→ 带块偏移的逐行结果。
 * 分块与规整都是确定性的：同一输入、同一方案得到同一批块，这是块级 checkpoint 能续跑的前提。
 * 边界：不写库、不建任务、不计费、不记用量（识别不走 `withCreditCharge`，见设计 §5 R-7）。
 */
import { readFile, rename, rm, stat } from "node:fs/promises";
import { TranscriptionError, createTranscriptionTransport } from "@muvka/providers";
import type { TranscriptChunk } from "@muvka/shared";
import { type FfmpegCommandRunner, buildTranscriptionChunkArgs, runFfmpeg } from "./ffmpeg";
import { providerPolicyFetch } from "./outboundPolicy";
import { ResourceBudgetError, readResponseBytes } from "./resourceBudget";
import type { ResolvedJobProvider } from "./workers";

/** `segments` 形状的固定分块长度，单位 ms（300 s；16 kHz 单声道 16-bit 约 9.6 MB，低于上传上限）。 */
export const TRANSCRIPTION_SEGMENTED_CHUNK_MS = 300_000;

/** `text` 形状（没有时间戳）的分块上限，单位 ms（30 s）：台词至少能以块为粒度落到镜头上。 */
export const TRANSCRIPTION_TEXT_CHUNK_MS = 30_000;

/** 单个识别请求的超时，单位 ms（300 s，自评：自部署服务处理 300 s 音频的上界）。 */
export const TRANSCRIPTION_REQUEST_TIMEOUT_MS = 300_000;

/** 规整后的识别分块：16 kHz、单声道、16-bit PCM wav 的 `[startMs, endMs)`。 */
export interface TranscriptionChunkPlan {
  index: number;
  startMs: number;
  endMs: number;
}

/** 把 `[from, to)` 按 `step` 切成连续块；末块可短。 */
function sliceFixed(from: number, to: number, step: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let start = from; start < to; start += step) out.push([start, Math.min(start + step, to)]);
  return out;
}

/**
 * 分块规划（纯函数）。
 * `segments`：固定 300 s 一块，镜头边界无关；`text`：给了镜头边界就按整镜聚合到不超过 30 s，
 * 单镜超过 30 s 在 30 s 的整数倍处切开；没给边界则固定 30 s。边界会先清洗（去重、排序、丢弃越界与 0）。
 * 时长非法（非有限、≤ 0）返回空数组。块之间首尾相接且覆盖 `[0, durationMs)`。
 */
export function planTranscriptionChunks(input: {
  durationMs: number;
  responseShape: "segments" | "text";
  shotBoundariesMs?: readonly number[];
}): TranscriptionChunkPlan[] {
  const { durationMs } = input;
  if (!Number.isFinite(durationMs) || durationMs <= 0) return [];
  const toPlan = (ranges: Array<[number, number]>): TranscriptionChunkPlan[] =>
    ranges.map(([startMs, endMs], index) => ({ index, startMs, endMs }));

  if (input.responseShape === "segments") {
    return toPlan(sliceFixed(0, durationMs, TRANSCRIPTION_SEGMENTED_CHUNK_MS));
  }
  const cuts = [
    ...new Set(
      (input.shotBoundariesMs ?? []).filter(
        (boundary) => Number.isFinite(boundary) && boundary > 0 && boundary < durationMs,
      ),
    ),
  ].sort((a, b) => a - b);
  if (cuts.length === 0) return toPlan(sliceFixed(0, durationMs, TRANSCRIPTION_TEXT_CHUNK_MS));

  const shots: Array<[number, number]> = [];
  let previous = 0;
  for (const cut of [...cuts, durationMs]) {
    shots.push([previous, cut]);
    previous = cut;
  }
  const ranges: Array<[number, number]> = [];
  let open: [number, number] | null = null;
  const closeOpen = () => {
    if (open) ranges.push(open);
    open = null;
  };
  for (const [start, end] of shots) {
    if (end - start > TRANSCRIPTION_TEXT_CHUNK_MS) {
      closeOpen();
      ranges.push(...sliceFixed(start, end, TRANSCRIPTION_TEXT_CHUNK_MS));
      continue;
    }
    if (open && end - open[0] <= TRANSCRIPTION_TEXT_CHUNK_MS) {
      open[1] = end;
    } else {
      closeOpen();
      open = [start, end];
    }
  }
  closeOpen();
  return toPlan(ranges);
}

/**
 * 把来源的一段规整成识别用 wav：先写 `<outputPath>.part`，非空后原子改名，所以任何时刻磁盘上
 * 只会有完整的块文件或 `.part` 残骸。空输出（来源在该区间没有音频数据）失败为 `transcription_chunk_empty`，
 * 可重试；`.part` 在任何失败路径都被清掉。返回写出的字节数。
 */
export async function normalizeAudioChunk(input: {
  sourcePath: string;
  chunk: TranscriptionChunkPlan;
  outputPath: string;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
}): Promise<number> {
  const partPath = `${input.outputPath}.part`;
  try {
    await runFfmpeg(
      buildTranscriptionChunkArgs({
        sourcePath: input.sourcePath,
        startMs: input.chunk.startMs,
        endMs: input.chunk.endMs,
        outputPath: partPath,
      }),
      {
        ...(input.runCommand ? { runCommand: input.runCommand } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );
    const size = await stat(partPath).then(
      (info) => info.size,
      () => 0,
    );
    if (size === 0) throw new Error("transcription_chunk_empty");
    await rename(partPath, input.outputPath);
    return size;
  } catch (error) {
    await rm(partPath, { force: true });
    await rm(input.outputPath, { force: true });
    throw error;
  }
}

/**
 * 识别一个块并换算成带绝对时间的结果。
 * `segments` 有效 → 每段加块起点偏移并夹在块内（起点落在块外的丢弃）；否则整块一行；空文本 → `lines: []`。
 * 单请求超时与调用方 `signal` 合并，调用方取消原样向上抛；响应超预算按可重试的 `transcription_response_invalid` 处理。
 */
export async function transcribeChunk(input: {
  resolved: ResolvedJobProvider;
  wavPath: string;
  chunk: TranscriptionChunkPlan;
  language?: string;
  signal?: AbortSignal;
  deps?: { fetchImpl?: typeof fetch; timeoutMs?: number };
}): Promise<TranscriptChunk> {
  const { resolved, chunk } = input;
  const transport = createTranscriptionTransport(
    resolved.def,
    { ...resolved.config, lastTestAt: null, lastTestOk: null },
    {
      fetchImpl: input.deps?.fetchImpl ?? providerPolicyFetch,
      readBody: readResponseBytes,
    },
  );
  const audio = await readFile(input.wavPath);
  // 读文件期间被取消时不再发请求；已中止的信号交给 fetch 也会拒绝，但这里更早、也不依赖实现。
  input.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(input.deps?.timeoutMs ?? TRANSCRIPTION_REQUEST_TIMEOUT_MS);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;

  let result: Awaited<ReturnType<typeof transport.transcribe>>;
  try {
    result = await transport.transcribe({
      audio,
      contentType: "audio/wav",
      model: resolved.modelName,
      ...(input.language !== undefined ? { language: input.language } : {}),
      signal,
    });
  } catch (error) {
    if (error instanceof ResourceBudgetError) {
      throw new TranscriptionError("transcription_response_invalid", "response is too large");
    }
    // 请求超时是「服务没在时限内回答」，与网络不可达同类、可重试；调用方取消则原样抛出。
    if (timeout.aborted && !input.signal?.aborted) {
      throw new TranscriptionError("transcription_unreachable", "request timed out");
    }
    throw error;
  }

  const lines: TranscriptChunk["lines"] = [];
  if (result.segments) {
    for (const segment of result.segments) {
      const startMs = chunk.startMs + segment.startMs;
      const endMs = Math.min(chunk.startMs + segment.endMs, chunk.endMs);
      if (startMs >= chunk.endMs || endMs <= startMs) continue;
      lines.push({ startMs, endMs, text: segment.text });
    }
  }
  const text = result.text.trim();
  if (lines.length === 0 && text) lines.push({ startMs: chunk.startMs, endMs: chunk.endMs, text });
  return { index: chunk.index, startMs: chunk.startMs, endMs: chunk.endMs, done: true, lines };
}
