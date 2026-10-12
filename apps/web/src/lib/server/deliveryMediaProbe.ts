/**
 * 交付门禁用的媒体探测：调 ffprobe 读容器与各条流的事实，归一化成固定字段并缓存。
 *
 * 数据流：`ffprobe -print_format json -show_format -show_streams` → 本模块 → 交付门禁评估器与规格校验。
 * 不变量：探测不可用或未知绝不返回值当成成功；只有 `status: "available"` 才带 `facts`，
 * 其余带 `error`（`classification` 区分「二进制/文件不存在」与「其余未知错误」）。
 * 缓存：按「媒体路径 + 源指纹」或「路径 + 大小 + mtimeMs」做键，最多 128 条，读命中即刷新为最新，
 * 超限只淘汰最旧一条；进程内有效，不落盘。
 * 边界：不判断交付是否合格，只提供事实；字幕 cue 不在这里解析。
 */

import { execFile as execFileCallback } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { FfmpegCommandResult, FfmpegCommandRunner } from "./ffmpeg";
import { parseEbur128Summary } from "./soundLibrary/soundMeasure";

const execFile = promisify(execFileCallback);
/** 单次 ffprobe 的默认超时，单位 ms。 */
const DEFAULT_TIMEOUT_MS = 15_000;
/** execFile stdout 上限；探测输出是元数据，4 MiB 已足够，超了按探测失败处理。 */
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
/** 实测响度（整段解码）的默认超时，单位 ms；自评：20 分钟成片本机解码约数秒到十几秒。 */
const DEFAULT_LOUDNESS_TIMEOUT_MS = 120_000;
/** ffmpeg 响度日志上限；ebur128 默认每 100 ms 一行，20 分钟约 1.5 MiB，留足余量。 */
const LOUDNESS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** 进程内探测缓存条数上限。 */
const MAX_CACHE_ENTRIES = 128;

/** 探测失败 code；`ffprobe_unavailable` 与 `media_unavailable` 属确定不可用，其余属未知。 */
export type DeliveryMediaProbeErrorCode =
  | "ffprobe_unavailable"
  | "media_unavailable"
  | "probe_cancelled"
  | "probe_timeout"
  | "probe_failed"
  | "probe_output_invalid";

/**
 * 探测失败原因。`classification` 决定下游归为哪一类失败：前者是「环境里没有 ffprobe」
 * 或「文件不存在」，属确定不可用；后者是超时、输出损坏等未知情况，不能当成「没有媒体」。
 */
export interface DeliveryMediaProbeError {
  code: DeliveryMediaProbeErrorCode;
  classification: "unavailable" | "unknown";
}

/** 比例事实：保留分子分母，`value` 是两者的商（画幅比较用它的数值）。 */
export interface MediaRatioFacts {
  numerator: number;
  denominator: number;
  value: number;
}

/** 一条流的探测事实；字段缺失一律为 null，不用 0 或空串代替。 */
export interface DeliveryMediaStreamFacts {
  /** ffprobe 的流序号，从 0 起；解析失败时退回流在数组里的下标。 */
  index: number;
  /** 归一化后的流类型，未知 codec_type 记 `unknown`。 */
  kind: "video" | "audio" | "subtitle" | "data" | "attachment" | "unknown";
  codec: string | null;
  profile: string | null;
  /** 流时长，单位秒。 */
  durationSec: number | null;
  /** 流码率，单位 bit/s。 */
  bitrateBps: number | null;
  /** 单位 px。 */
  width: number | null;
  /** 单位 px。 */
  height: number | null;
  pixelFormat: string | null;
  /** 帧率，单位帧/秒；优先 `avg_frame_rate`，回退 `r_frame_rate`。 */
  framesPerSecond: number | null;
  sampleAspectRatio: MediaRatioFacts | null;
  displayAspectRatio: MediaRatioFacts | null;
  /** 归一化到 (-180, 180] 的旋转角度，单位度。 */
  rotationDegrees: number | null;
  channels: number | null;
  /** 采样率，单位 Hz。 */
  sampleRateHz: number | null;
}

/** 归一化后的容器级与首条视频/音频/字幕事实，供规格校验直接取值。 */
export interface DeliveryMediaFacts {
  /** ffprobe 的 format_name 按逗号拆开，例如 `mov,mp4,m4a,3gp,3g2,mj2`。 */
  container: string[];
  /** 容器与各流时长里的最大值，单位秒；全都探测不到时为 null。 */
  durationSec: number | null;
  /** 容器整体码率，单位 bit/s。 */
  bitrateBps: number | null;
  streams: DeliveryMediaStreamFacts[];
  video: {
    present: boolean;
    codec: string | null;
    pixelFormat: string | null;
    /** 首条视频流的宽高，单位 px；缺一项即视为没有分辨率。 */
    resolution: { width: number; height: number } | null;
    framesPerSecond: number | null;
    sampleAspectRatio: MediaRatioFacts | null;
    displayAspectRatio: MediaRatioFacts | null;
    rotationDegrees: number | null;
    bitrateBps: number | null;
  };
  audio: {
    present: boolean;
    codec: string | null;
    channels: number | null;
    sampleRateHz: number | null;
    bitrateBps: number | null;
    /**
     * 响度事实：默认只读 ffprobe tags（lavfi.r128 系列）里已有的值，没有就是 null；
     * 调用方传 `measureLoudness` 时改由 ffmpeg `ebur128=peak=true` 实测覆盖。积分响度单位 LUFS，
     * 真峰值单位 dBTP；测量失败（解析不了、ffmpeg 缺失）保持 null，由规格校验记 `unchecked`。
     */
    loudness: {
      integratedLufs: number | null;
      truePeak: number | null;
    };
  };
  subtitles: {
    present: boolean;
    count: number;
    /** 去重后的字幕编码名列表。 */
    codecs: string[];
  };
}

/** 探测结果：`available` 才有 `facts`；其余状态带 `error` 且 `cached` 恒为 false。 */
export type DeliveryMediaProbeResult =
  | { status: "available"; facts: DeliveryMediaFacts; cached: boolean }
  | { status: "unavailable" | "unknown"; error: DeliveryMediaProbeError; cached: false };

/** 探测调用参数；`runCommand` 只给测试注入，生产走 `execFile`。 */
export interface ProbeDeliveryMediaInput {
  mediaPath: string;
  /** 单位 ms；非正数或非有限值直接按 `probe_timeout` 返回。 */
  timeoutMs?: number;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
  /** 已经算好的源指纹；注入 runner 或调用方持有指纹时用它，省掉 stat 与重复探测。 */
  sourceFingerprint?: string;
  /** 为真且有音频流时，另跑一遍 ffmpeg 实测集成响度与真峰值；结果与未测量的探测分开缓存。 */
  measureLoudness?: boolean;
  /** 实测响度的超时，单位 ms；缺省 120 s（自评）。 */
  loudnessTimeoutMs?: number;
}

/** ffprobe 输出的原始形状，只声明用到的键；值类型未知，逐字段归一化时才判断。 */
interface RawProbeStream {
  index?: unknown;
  codec_type?: unknown;
  codec_name?: unknown;
  profile?: unknown;
  duration?: unknown;
  bit_rate?: unknown;
  width?: unknown;
  height?: unknown;
  pix_fmt?: unknown;
  avg_frame_rate?: unknown;
  r_frame_rate?: unknown;
  sample_aspect_ratio?: unknown;
  display_aspect_ratio?: unknown;
  channels?: unknown;
  sample_rate?: unknown;
  tags?: Record<string, unknown>;
  side_data_list?: Array<Record<string, unknown>>;
}

/** ffprobe JSON 文档的原始形状；`streams` 不是数组即判输出无效。 */
interface RawProbeDocument {
  streams?: RawProbeStream[];
  format?: {
    format_name?: unknown;
    duration?: unknown;
    bit_rate?: unknown;
    tags?: Record<string, unknown>;
  };
}

/** 解析探测输出时发现的结构问题，携带要返回给调用方的错误 code。 */
class ProbeExecutionError extends Error {
  constructor(readonly code: DeliveryMediaProbeErrorCode) {
    super(code);
    this.name = "ProbeExecutionError";
  }
}

const probeCache = new Map<string, DeliveryMediaFacts>();

/** 清空进程内探测缓存，测试或媒体被替换后调用。 */
export function clearDeliveryMediaProbeCache(): void {
  probeCache.clear();
}

/** 读缓存并把它移到 Map 末尾（最近使用），配合 `rememberFacts` 的淘汰策略。 */
function cachedFacts(key: string): DeliveryMediaFacts | undefined {
  const facts = probeCache.get(key);
  if (!facts) return undefined;
  probeCache.delete(key);
  probeCache.set(key, facts);
  return facts;
}

/** 写缓存；超过上限时删掉 Map 头部那一条（最久未使用）。 */
function rememberFacts(key: string, facts: DeliveryMediaFacts): void {
  probeCache.set(key, facts);
  if (probeCache.size <= MAX_CACHE_ENTRIES) return;
  const oldestKey = probeCache.keys().next().value;
  if (typeof oldestKey === "string") probeCache.delete(oldestKey);
}

/** 接受数字或数字字符串；非有限值返回 null，空串也算缺失。 */
function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 在 `finiteNumber` 基础上要求 ≥ 0；时长、码率这类不能为负的字段用它。 */
function nonNegativeNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

/** 正整数：宽高、声道数、采样率用它，0 与小数都算缺失。 */
function positiveInteger(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 去空白后非空才算有值；空串一律当缺失。 */
function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * 解析 `a:b` 或 `a/b` 形式的比例字符串，同时保留分子分母与商。
 *
 * ffprobe 在无法计算时给 `N/A`、`0:1`、`0/0`，这些都算缺失；分母为 0 也返回 null，
 * 避免下游拿到 Infinity。
 */
function ratio(value: unknown): MediaRatioFacts | null {
  const raw = textValue(value);
  if (!raw || raw === "N/A" || raw === "0:1" || raw === "0/0") return null;
  const match = raw.match(/^(-?\d+(?:\.\d+)?)[:/](-?\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return null;
  }
  return { numerator, denominator, value: numerator / denominator };
}

/**
 * 旋转角度优先取 `side_data_list[].rotation`，回退旧版的 `tags.rotate`。
 * 归一化到 (-180, 180]：手机竖拍常见 90/270，也有容器写 -90，统一成同一个语义。
 */
function normalizedRotation(stream: RawProbeStream): number | null {
  const sideDataRotation = stream.side_data_list
    ?.map((entry) => finiteNumber(entry.rotation))
    .find((value): value is number => value !== null);
  const rotation = sideDataRotation ?? finiteNumber(stream.tags?.rotate);
  if (rotation === null) return null;
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized > 180 ? normalized - 360 : normalized;
}

/** codec_type 归一化；出现没见过的类型记 `unknown`，不丢弃这条流。 */
function streamKind(value: unknown): DeliveryMediaStreamFacts["kind"] {
  switch (value) {
    case "video":
    case "audio":
    case "subtitle":
    case "data":
    case "attachment":
      return value;
    default:
      return "unknown";
  }
}

/** 把一条原始流逐字段归一化，缺字段留 null；`fallbackIndex` 用于 ffprobe 没给 index 时。 */
function normalizedStream(stream: RawProbeStream, fallbackIndex: number): DeliveryMediaStreamFacts {
  const avgFps = ratio(stream.avg_frame_rate);
  const rawFps = ratio(stream.r_frame_rate);
  return {
    index: nonNegativeNumber(stream.index) ?? fallbackIndex,
    kind: streamKind(stream.codec_type),
    codec: textValue(stream.codec_name),
    profile: textValue(stream.profile),
    durationSec: nonNegativeNumber(stream.duration),
    bitrateBps: nonNegativeNumber(stream.bit_rate),
    width: positiveInteger(stream.width),
    height: positiveInteger(stream.height),
    pixelFormat: textValue(stream.pix_fmt),
    framesPerSecond: avgFps?.value ?? rawFps?.value ?? null,
    sampleAspectRatio: ratio(stream.sample_aspect_ratio),
    displayAspectRatio: ratio(stream.display_aspect_ratio),
    rotationDegrees: normalizedRotation(stream),
    channels: positiveInteger(stream.channels),
    sampleRateHz: positiveInteger(stream.sample_rate),
  };
}

/**
 * 从多组 tags 里按名字找第一个可解析的数字。
 *
 * 标签名比对不区分大小写；`tags` 传数组是为了按「音频流 → 视频流 → 容器」的顺序找，
 * 不同封装把 r128 响度标签放在不同层。
 */
function tagNumber(
  tags: Array<Record<string, unknown> | undefined>,
  names: string[],
): number | null {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const collection of tags) {
    if (!collection) continue;
    for (const [key, value] of Object.entries(collection)) {
      if (!wanted.has(key.toLowerCase())) continue;
      const parsed = finiteNumber(value);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/**
 * 解析 ffprobe JSON 并归一化。顶层不是对象或缺 `streams` 数组时抛
 * `probe_output_invalid`，不能把坏输出当成「没有媒体」。
 *
 * 视频/音频只取首条流（转码产物按约定只有一条）；时长取容器与各流候选里的最大值，
 * 因为部分封装的容器时长会比实际流短。
 */
function parseProbeOutput(stdout: string): DeliveryMediaFacts {
  let raw: RawProbeDocument;
  try {
    raw = JSON.parse(stdout) as RawProbeDocument;
  } catch {
    throw new ProbeExecutionError("probe_output_invalid");
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.streams)) {
    throw new ProbeExecutionError("probe_output_invalid");
  }

  const streams = raw.streams.map(normalizedStream);
  const rawVideo = raw.streams.find((stream) => stream.codec_type === "video");
  const rawAudio = raw.streams.find((stream) => stream.codec_type === "audio");
  const video = streams.find((stream) => stream.kind === "video");
  const audio = streams.find((stream) => stream.kind === "audio");
  const subtitleStreams = streams.filter((stream) => stream.kind === "subtitle");
  const durationCandidates = [
    nonNegativeNumber(raw.format?.duration),
    ...streams.map((stream) => stream.durationSec),
  ].filter((value): value is number => value !== null);

  return {
    container: (textValue(raw.format?.format_name) ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
    durationSec: durationCandidates.length > 0 ? Math.max(...durationCandidates) : null,
    bitrateBps: nonNegativeNumber(raw.format?.bit_rate),
    streams,
    video: {
      present: Boolean(video),
      codec: video?.codec ?? null,
      pixelFormat: video?.pixelFormat ?? null,
      resolution:
        video?.width && video.height ? { width: video.width, height: video.height } : null,
      framesPerSecond: video?.framesPerSecond ?? null,
      sampleAspectRatio: video?.sampleAspectRatio ?? null,
      displayAspectRatio: video?.displayAspectRatio ?? null,
      rotationDegrees: video?.rotationDegrees ?? null,
      bitrateBps: video?.bitrateBps ?? null,
    },
    audio: {
      present: Boolean(audio),
      codec: audio?.codec ?? null,
      channels: audio?.channels ?? null,
      sampleRateHz: audio?.sampleRateHz ?? null,
      bitrateBps: audio?.bitrateBps ?? null,
      loudness: {
        integratedLufs: tagNumber(
          [rawAudio?.tags, rawVideo?.tags, raw.format?.tags],
          ["lavfi.r128.i", "r128_i", "integrated_loudness"],
        ),
        truePeak: tagNumber(
          [rawAudio?.tags, rawVideo?.tags, raw.format?.tags],
          ["lavfi.r128.true_peak", "r128_true_peak", "true_peak"],
        ),
      },
    },
    subtitles: {
      present: subtitleStreams.length > 0,
      count: subtitleStreams.length,
      codecs: [
        ...new Set(subtitleStreams.flatMap((stream) => (stream.codec ? [stream.codec] : []))),
      ],
    },
  };
}

/** 取命令的 stdout；结果不是对象或 stdout 为空串时抛 `probe_output_invalid`。 */
function commandStdout(result: FfmpegCommandResult | unknown): string {
  if (!result || typeof result !== "object") throw new ProbeExecutionError("probe_output_invalid");
  const stdout = (result as FfmpegCommandResult).stdout;
  if (typeof stdout !== "string" || !stdout.trim()) {
    throw new ProbeExecutionError("probe_output_invalid");
  }
  return stdout;
}

/**
 * 把异常归类成错误 code。先看调用方的 signal（主动取消优先），再看本模块自己抛的
 * 解析错误，最后按 `ENOENT`（没有 ffprobe）与超时（`ETIMEDOUT` 或 `TimeoutError`）判断；
 * 认不出来的一律 `probe_failed`。
 */
function errorCode(error: unknown, signal?: AbortSignal): DeliveryMediaProbeErrorCode {
  if (signal?.aborted) return "probe_cancelled";
  if (error instanceof ProbeExecutionError) return error.code;
  if (error && typeof error === "object") {
    const candidate = error as { code?: unknown; name?: unknown };
    if (candidate.code === "ENOENT") return "ffprobe_unavailable";
    if (candidate.code === "ETIMEDOUT" || candidate.name === "TimeoutError") {
      return "probe_timeout";
    }
  }
  return "probe_failed";
}

/**
 * 错误 code → 探测结果：只有「没有 ffprobe」和「没有媒体文件」算 `unavailable`，
 * 其余（超时、取消、输出损坏）算 `unknown`。两类都不带 facts，调用方必须按未探测处理。
 */
function resultForError(code: DeliveryMediaProbeErrorCode): DeliveryMediaProbeResult {
  const classification =
    code === "ffprobe_unavailable" || code === "media_unavailable" ? "unavailable" : "unknown";
  return { status: classification, error: { code, classification }, cached: false };
}

/**
 * 缓存键的优先级：显式源指纹 > 注入 runner 时只用路径 > `stat` 出的「路径 + 大小 + mtimeMs」。
 *
 * 注入 runner 意味着测试替身，媒体内容不会变，按路径缓存即可。文件不存在或不是普通文件时
 * 抛 `media_unavailable`，由调用方折成探测结果。
 */
async function cacheKey(input: ProbeDeliveryMediaInput): Promise<string> {
  if (input.sourceFingerprint?.trim())
    return `${input.mediaPath}\0${input.sourceFingerprint.trim()}`;
  if (input.runCommand) return input.mediaPath;
  try {
    const metadata = await stat(input.mediaPath);
    if (!metadata.isFile()) throw new ProbeExecutionError("media_unavailable");
    return `${input.mediaPath}\0${metadata.size}\0${metadata.mtimeMs}`;
  } catch (error) {
    if (error instanceof ProbeExecutionError) throw error;
    throw new ProbeExecutionError("media_unavailable");
  }
}

/**
 * 跑注入的 runner，并用 Promise.race 加超时与取消边界：注入实现可能不理会 signal，
 * 所以不能只依赖 runner 自身。无论成败都在 finally 里清掉定时器与 abort 监听。
 */
async function runInjectedCommand(
  runner: FfmpegCommandRunner,
  command: "ffprobe" | "ffmpeg",
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FfmpegCommandResult | unknown> {
  if (signal?.aborted) throw new ProbeExecutionError("probe_cancelled");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  const boundary = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ProbeExecutionError("probe_timeout")), timeoutMs);
    if (signal) {
      abortListener = () => reject(new ProbeExecutionError("probe_cancelled"));
      signal.addEventListener("abort", abortListener, { once: true });
    }
  });
  try {
    return await Promise.race([runner(command, args), boundary]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

/**
 * 直接用 `execFile` 跑 ffprobe：超时与取消合并成一个 signal 交给子进程，
 * 但 catch 里仍按「调用方取消优先于超时」重新归类，避免两者同时触发时把取消报成超时。
 */
async function runDefaultCommand(
  command: "ffprobe" | "ffmpeg",
  args: string[],
  timeoutMs: number,
  maxBuffer: number,
  signal?: AbortSignal,
): Promise<FfmpegCommandResult | unknown> {
  if (signal?.aborted) throw new ProbeExecutionError("probe_cancelled");
  const timeout = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await execFile(command, args, {
      windowsHide: true,
      signal: combinedSignal,
      maxBuffer,
    });
  } catch (error) {
    if (signal?.aborted) throw new ProbeExecutionError("probe_cancelled");
    if (timeout.aborted) throw new ProbeExecutionError("probe_timeout");
    throw error;
  }
}

/**
 * 固定的 ffprobe 参数：`-v error` 只留错误、JSON 格式、同时导出 format 与 streams。
 * `-i` 放在最后，路径原样传给子进程，不做 shell 转义（execFile 不经过 shell）。
 */
async function readFacts(
  input: ProbeDeliveryMediaInput,
  timeoutMs: number,
): Promise<DeliveryMediaFacts> {
  const args = [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    "-i",
    input.mediaPath,
  ];
  const result = input.runCommand
    ? await runInjectedCommand(input.runCommand, "ffprobe", args, timeoutMs, input.signal)
    : await runDefaultCommand("ffprobe", args, timeoutMs, MAX_BUFFER_BYTES, input.signal);
  return parseProbeOutput(commandStdout(result));
}

/**
 * 用 ffmpeg `ebur128=peak=true` 解码整段音频实测响度；日志在 stderr，由 `parseEbur128Summary` 解析。
 * 调用方取消抛 `probe_cancelled`；其余失败（ffmpeg 缺失、超时、解析不了）一律返回 null，
 * 让规格校验记 `unchecked`，不能当通过。
 */
async function measureLoudnessFacts(
  input: ProbeDeliveryMediaInput,
): Promise<DeliveryMediaFacts["audio"]["loudness"]> {
  const unmeasured = { integratedLufs: null, truePeak: null };
  const timeoutMs = input.loudnessTimeoutMs ?? DEFAULT_LOUDNESS_TIMEOUT_MS;
  const args = [
    "-hide_banner",
    "-nostats",
    "-i",
    input.mediaPath,
    "-vn",
    "-af",
    "ebur128=peak=true",
    "-f",
    "null",
    "-",
  ];
  try {
    const result = input.runCommand
      ? await runInjectedCommand(input.runCommand, "ffmpeg", args, timeoutMs, input.signal)
      : await runDefaultCommand("ffmpeg", args, timeoutMs, LOUDNESS_MAX_BUFFER_BYTES, input.signal);
    const log =
      result && typeof result === "object"
        ? `${String((result as FfmpegCommandResult).stdout ?? "")}\n${String((result as FfmpegCommandResult).stderr ?? "")}`
        : "";
    const summary = parseEbur128Summary(log);
    return {
      integratedLufs: summary.integratedLufs,
      truePeak: Number.isFinite(summary.truePeakDb) ? summary.truePeakDb : null,
    };
  } catch (error) {
    if (input.signal?.aborted) throw new ProbeExecutionError("probe_cancelled");
    if (error instanceof ProbeExecutionError && error.code === "probe_cancelled") throw error;
    return unmeasured;
  }
}

/**
 * 读媒体事实。未知与不可用一律不当作成功：调用方拿不到 facts 就只能按未取证处理。
 *
 * 缓存命中直接返回且不改 `cached` 之外的字段。参数非法（空路径、非正超时）在探测前
 * 就短路返回，避免无意义地起子进程。
 */
export async function probeDeliveryMedia(
  input: ProbeDeliveryMediaInput,
): Promise<DeliveryMediaProbeResult> {
  if (!input.mediaPath.trim()) return resultForError("media_unavailable");
  if (input.signal?.aborted) return resultForError("probe_cancelled");
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return resultForError("probe_timeout");

  let key: string;
  try {
    key = await cacheKey(input);
  } catch (error) {
    return resultForError(errorCode(error, input.signal));
  }
  if (input.signal?.aborted) return resultForError("probe_cancelled");
  // 带实测响度的结果与只读 ffprobe 的结果内容不同，必须分开缓存，否则先未测量会让后面的测量永远命中旧值。
  if (input.measureLoudness) key = `${key}\0loudness`;

  const cached = cachedFacts(key);
  if (cached) {
    return { status: "available", facts: cached, cached: true };
  }

  try {
    const probed = await readFacts(input, timeoutMs);
    const facts =
      input.measureLoudness && probed.audio.present
        ? {
            ...probed,
            audio: { ...probed.audio, loudness: await measureLoudnessFacts(input) },
          }
        : probed;
    rememberFacts(key, facts);
    return { status: "available", facts, cached: false };
  } catch (error) {
    return resultForError(errorCode(error, input.signal));
  }
}
