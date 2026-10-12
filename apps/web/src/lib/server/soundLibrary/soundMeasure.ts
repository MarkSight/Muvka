/**
 * 音效素材的 ffmpeg 测量（D-414）：把一个音频文件量成 {@link SoundMeasurement}，供入库校验判定函数使用。
 *
 * 数据通道：本地音频文件 → ffprobe（时长 / 采样率 / 声道 / 编码）+ 一遍 ffmpeg 分析链
 * （`ebur128` 响度与真峰值、`astats` 峰值 / RMS / 直流偏移、`silencedetect` 首尾静音、
 * `aspectralstats` 频谱统计）→ 本模块解析 → `SoundMeasurement`。
 * 边界：只测量，不判定、不规范化；判定（阈值与错误码）归 `soundAssetQa` 纯函数，其入参就是本结构。
 * 循环点（`loop`）只在调用方声明素材可循环时才测：取尾窗 `[end-w, end)` 与首窗 `[0, w)`（w 默认 1 s） 比 RMS 与频谱质心，
 * 再把「尾窗 → 首窗」做 50 ms 交叉淡化拼成接缝段，看接缝峰值相对两窗峰值有无跳变。
 * 单位：时长 ms、响度 LUFS、峰值 dB（相对满幅）、频率 Hz。静音文件的 `integratedLufs` 为 `null`。
 */
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { runFfmpeg } from "../ffmpeg";

const execFile = promisify(execFileCallback);

/** 循环点测量结果；窗长取自 {@link MeasureSoundOptions.loopWindowMs}。 */
export interface SoundLoopMeasurement {
  windowMs: number;
  /** 尾窗与首窗 RMS 之差的绝对值，dB。 */
  rmsDiffDb: number;
  /**
   * 尾窗与首窗频谱质心之差 ÷ max(两窗质心, 两窗平均展宽)。分母含展宽是对设计稿「质心差 ≤ 15%」的修正：
   * 低频、宽带的床（电梯、车厢、低频 drone）质心只有一百多 Hz，随机起伏就能让相对差到 0.3 以上，
   * 而它们的展宽有数百 Hz，按展宽折算才反映「听感上频谱是否换了一块」。
   */
  centroidDiffRatio: number;
  /** 接缝段峰值减两窗峰值较大者，dB；明显大于 0 表示接缝处有跳变（咔哒）。 */
  seamPeakJumpDb: number;
}

/** 一次测量的完整结果；`soundAssetQa` 的判定函数以它为入参。 */
export interface SoundMeasurement {
  durationMs: number;
  sampleRateHz: number;
  channels: number;
  codec: string;
  /** 整体响度；音频全程低于绝对门限（静音）时为 `null`。 */
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  /** 真峰值，dBTP。 */
  truePeakDb: number;
  /** 采样峰值，dBFS。 */
  samplePeakDb: number;
  rmsDb: number;
  /** 峰值因子（峰值 / RMS），dB。 */
  crestFactorDb: number;
  /** 直流偏移，满幅比例（-1～1）。 */
  dcOffset: number;
  /** 触顶（≥ -0.01 dBFS）的采样数；未触顶为 0。 */
  clippedSamples: number;
  leadingSilenceMs: number;
  trailingSilenceMs: number;
  /** 频谱质心（帧均值，仅计非静音帧），Hz。 */
  spectralCentroidHz: number;
  /** 频谱展宽（围绕质心的标准差），Hz。 */
  spectralSpreadHz: number;
  /** 频谱平坦度，0（纯音）～1（白噪声）。 */
  spectralFlatness: number;
  loop: SoundLoopMeasurement | null;
}

export interface MeasureSoundOptions {
  /** 为真时测循环点。 */
  loop?: boolean;
  /** 循环窗长，ms，默认 1000（设计稿初值 200 ms 实测质心 / RMS 方差太大：同一条无缝床的相对质心差可达 0.3～0.4，窗口取 1 s 才稳定）。 */
  loopWindowMs?: number;
  /** 首尾静音门限，dB，默认 -50。 */
  silenceThresholdDb?: number;
}

/** 解析 `ebur128=peak=true` 日志末尾的 Summary；日志里没有 Summary 抛 `ebur128_unparsed`。 */
export function parseEbur128Summary(log: string): {
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  truePeakDb: number;
} {
  const summaryIndex = log.lastIndexOf("Summary:");
  if (summaryIndex < 0) throw new Error("ebur128_unparsed");
  const summary = log.slice(summaryIndex);
  const read = (pattern: RegExp): number | null => {
    const match = pattern.exec(summary);
    if (!match?.[1]) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : null;
  };
  const truePeak = read(/Peak:\s+(-?[\d.]+|-inf) dBFS/);
  return {
    integratedLufs: read(/I:\s+(-?[\d.]+) LUFS/),
    loudnessRangeLu: read(/LRA:\s+(-?[\d.]+) LU/),
    truePeakDb: truePeak ?? Number.NEGATIVE_INFINITY,
  };
}

/** 解析 `astats` 日志里 `Overall` 段（多声道时取汇总，单声道时与 Channel 段相同）。 */
export function parseAstatsOverall(log: string): {
  samplePeakDb: number;
  rmsDb: number;
  crestFactorDb: number;
  dcOffset: number;
  peakCount: number;
} {
  const overallIndex = log.lastIndexOf("Overall");
  if (overallIndex < 0) throw new Error("astats_unparsed");
  const section = log.slice(overallIndex);
  const read = (label: string): number => {
    const match = new RegExp(`${label}:\\s+(-?[\\d.]+|-inf|inf|nan)`).exec(section);
    if (!match?.[1]) return Number.NaN;
    if (match[1] === "-inf") return Number.NEGATIVE_INFINITY;
    if (match[1] === "inf") return Number.POSITIVE_INFINITY;
    return Number(match[1]);
  };
  const peak = read("Peak level dB");
  const rms = read("RMS level dB");
  return {
    samplePeakDb: peak,
    rmsDb: rms,
    // Overall 段不带 Crest factor，用峰值减 RMS 自算（dB）。
    crestFactorDb: Number.isFinite(peak - rms) ? peak - rms : 0,
    dcOffset: Number.isFinite(read("DC offset")) ? read("DC offset") : 0,
    peakCount: Number.isFinite(read("Peak count")) ? read("Peak count") : 0,
  };
}

/** 解析 `silencedetect` 日志，返回首部与尾部静音时长（ms）；`durationMs` 用于判定尾部静音延伸到文件末尾。 */
export function parseSilenceEdges(
  log: string,
  durationMs: number,
): { leadingSilenceMs: number; trailingSilenceMs: number } {
  const starts = [...log.matchAll(/silence_start:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]) * 1000);
  const ends = [...log.matchAll(/silence_end:\s*(-?[\d.]+)/g)].map((m) => Number(m[1]) * 1000);
  let leading = 0;
  if (starts.length > 0 && (starts[0] ?? Number.POSITIVE_INFINITY) <= 1) {
    leading = ends.length > 0 ? (ends[0] ?? 0) : durationMs;
  }
  let trailing = 0;
  const lastStart = starts[starts.length - 1];
  if (lastStart !== undefined) {
    const lastEnd = ends[ends.length - 1];
    if (ends.length < starts.length) trailing = Math.max(0, durationMs - lastStart);
    else if (lastEnd !== undefined && durationMs - lastEnd <= 2) {
      trailing = Math.max(0, durationMs - lastStart);
    }
  }
  return { leadingSilenceMs: Math.max(0, leading), trailingSilenceMs: trailing };
}

/** 解析 `ametadata=print` 输出里的 `lavfi.aspectralstats.1.*`，对非静音帧取均值。 */
export function parseSpectralStats(output: string): {
  centroidHz: number;
  spreadHz: number;
  flatness: number;
} {
  const collect = (key: string): number[] =>
    [
      ...output.matchAll(
        new RegExp(`lavfi\\.aspectralstats\\.1\\.${key}=(-?[\\d.eE+-]+|nan|inf)`, "g"),
      ),
    ]
      .map((m) => Number(m[1]))
      .filter(Number.isFinite);
  const centroids = collect("centroid");
  const spreads = collect("spread");
  const flatness = collect("flatness");
  // 静音帧质心为 0，混进均值会把有声部分拉低；只计质心 > 0 的帧。
  const live = centroids.map((value, index) => ({ value, index })).filter((x) => x.value > 0);
  const mean = (values: number[], indexes: number[]): number =>
    indexes.length === 0
      ? 0
      : indexes.reduce((sum, i) => sum + (values[i] ?? 0), 0) / indexes.length;
  const indexes = live.map((x) => x.index);
  return {
    centroidHz: mean(centroids, indexes),
    spreadHz: mean(spreads, indexes),
    flatness: mean(flatness, indexes),
  };
}

function stderrOf(result: unknown): string {
  const record = result as { stderr?: string } | null;
  return String(record?.stderr ?? "");
}

function stdoutOf(result: unknown): string {
  const record = result as { stdout?: string } | null;
  return String(record?.stdout ?? "");
}

async function probe(path: string): Promise<{
  durationMs: number;
  sampleRateHz: number;
  channels: number;
  codec: string;
}> {
  const { stdout } = await execFile(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "stream=codec_name,sample_rate,channels:format=duration",
      "-of",
      "json",
      path,
    ],
    { windowsHide: true },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ codec_name?: string; sample_rate?: string; channels?: number }>;
    format?: { duration?: string };
  };
  const stream = parsed.streams?.[0];
  if (!stream) throw new Error("sound_no_audio_stream");
  return {
    durationMs: Math.round(Number(parsed.format?.duration ?? 0) * 1000),
    sampleRateHz: Number(stream.sample_rate ?? 0),
    channels: stream.channels ?? 0,
    codec: stream.codec_name ?? "unknown",
  };
}

/** 对一个滤镜链跑一遍分析，返回 stdout 与 stderr（ffmpeg 的统计在 stderr，`ametadata` 打印在 stdout）。 */
async function analyze(
  path: string,
  filter: string,
  extraInputArgs: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  const result = await runFfmpeg([
    "-hide_banner",
    "-nostats",
    ...extraInputArgs,
    "-i",
    path,
    "-af",
    filter,
    "-f",
    "null",
    "-",
  ]);
  return { stdout: stdoutOf(result), stderr: stderrOf(result) };
}

const SPECTRAL = "aspectralstats=win_size=4096:measure=centroid+spread+flatness";

/** 循环窗内用较短 FFT 窗，保证窗内有足够帧数做质心均值。 */
const SPECTRAL_SHORT = "aspectralstats=win_size=4096:measure=centroid+spread+flatness";

/** 取文件一个时间窗的 RMS（dB）与频谱质心（Hz）、峰值（dB）。 */
async function measureWindow(
  path: string,
  startSec: number,
  lengthSec: number,
): Promise<{ rmsDb: number; centroidHz: number; spreadHz: number; peakDb: number }> {
  const window = `atrim=start=${startSec.toFixed(4)}:duration=${lengthSec.toFixed(4)},asetpts=PTS-STARTPTS`;
  const { stdout, stderr } = await analyze(
    path,
    `${window},astats=metadata=0,${SPECTRAL_SHORT},ametadata=mode=print:file=-`,
  );
  const stats = parseAstatsOverall(stderr);
  const spectral = parseSpectralStats(stdout);
  return {
    rmsDb: stats.rmsDb,
    peakDb: stats.samplePeakDb,
    centroidHz: spectral.centroidHz,
    spreadHz: spectral.spreadHz,
  };
}

async function measureLoop(
  path: string,
  durationMs: number,
  windowMs: number,
): Promise<SoundLoopMeasurement> {
  const windowSec = windowMs / 1000;
  const durationSec = durationMs / 1000;
  const tail = await measureWindow(path, Math.max(0, durationSec - windowSec), windowSec);
  const head = await measureWindow(path, 0, windowSec);
  // 接缝段：尾窗在前、首窗在后，50 ms 交叉淡化；再测它的峰值。
  const seamLog = await runFfmpeg([
    "-hide_banner",
    "-nostats",
    "-i",
    path,
    "-i",
    path,
    "-filter_complex",
    `[0:a]atrim=start=${Math.max(0, durationSec - windowSec).toFixed(4)}:duration=${windowSec.toFixed(4)},asetpts=PTS-STARTPTS[t];[1:a]atrim=start=0:duration=${windowSec.toFixed(4)},asetpts=PTS-STARTPTS[h];[t][h]acrossfade=d=0.05:c1=tri:c2=tri,astats=metadata=0[s]`,
    "-map",
    "[s]",
    "-f",
    "null",
    "-",
  ]);
  const seam = parseAstatsOverall(stderrOf(seamLog));
  const reference = Math.max(tail.centroidHz, head.centroidHz, (tail.spreadHz + head.spreadHz) / 2);
  return {
    windowMs,
    rmsDiffDb: Math.abs(tail.rmsDb - head.rmsDb),
    centroidDiffRatio: reference > 0 ? Math.abs(tail.centroidHz - head.centroidHz) / reference : 0,
    seamPeakJumpDb: seam.samplePeakDb - Math.max(tail.peakDb, head.peakDb),
  };
}

/** 测量一个音频文件；ffmpeg / ffprobe 不可用时抛对应错误。 */
export async function measureSoundFile(
  path: string,
  options: MeasureSoundOptions = {},
): Promise<SoundMeasurement> {
  const info = await probe(path);
  const silenceDb = options.silenceThresholdDb ?? -50;
  const chain = [
    "ebur128=peak=true",
    "astats=metadata=0",
    `silencedetect=n=${silenceDb}dB:d=0.005`,
    SPECTRAL,
    "ametadata=mode=print:file=-",
  ].join(",");
  const { stdout, stderr } = await analyze(path, chain);
  const loudness = parseEbur128Summary(stderr);
  const stats = parseAstatsOverall(stderr);
  const edges = parseSilenceEdges(stderr, info.durationMs);
  const spectral = parseSpectralStats(stdout);
  return {
    ...info,
    integratedLufs: loudness.integratedLufs,
    loudnessRangeLu: loudness.loudnessRangeLu,
    truePeakDb: loudness.truePeakDb,
    samplePeakDb: stats.samplePeakDb,
    rmsDb: stats.rmsDb,
    crestFactorDb: stats.crestFactorDb,
    dcOffset: stats.dcOffset,
    clippedSamples: stats.samplePeakDb >= -0.01 ? stats.peakCount : 0,
    ...edges,
    spectralCentroidHz: spectral.centroidHz,
    spectralSpreadHz: spectral.spreadHz,
    spectralFlatness: spectral.flatness,
    loop: options.loop
      ? await measureLoop(path, info.durationMs, options.loopWindowMs ?? 1000)
      : null,
  };
}
