import { execFile as execFileCallback } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { FfmpegCommandResult, FfmpegCommandRunner } from "./ffmpeg";

const execFile = promisify(execFileCallback);
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;

export type DeliveryMediaProbeErrorCode =
  | "ffprobe_unavailable"
  | "media_unavailable"
  | "probe_cancelled"
  | "probe_timeout"
  | "probe_failed"
  | "probe_output_invalid";

export interface DeliveryMediaProbeError {
  code: DeliveryMediaProbeErrorCode;
  classification: "unavailable" | "unknown";
}

export interface MediaRatioFacts {
  numerator: number;
  denominator: number;
  value: number;
}

export interface DeliveryMediaStreamFacts {
  index: number;
  kind: "video" | "audio" | "subtitle" | "data" | "attachment" | "unknown";
  codec: string | null;
  profile: string | null;
  durationSec: number | null;
  bitrateBps: number | null;
  width: number | null;
  height: number | null;
  pixelFormat: string | null;
  framesPerSecond: number | null;
  sampleAspectRatio: MediaRatioFacts | null;
  displayAspectRatio: MediaRatioFacts | null;
  rotationDegrees: number | null;
  channels: number | null;
  sampleRateHz: number | null;
}

export interface DeliveryMediaFacts {
  container: string[];
  durationSec: number | null;
  bitrateBps: number | null;
  streams: DeliveryMediaStreamFacts[];
  video: {
    present: boolean;
    codec: string | null;
    pixelFormat: string | null;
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
    loudness: {
      integratedLufs: number | null;
      truePeak: number | null;
    };
  };
  subtitles: {
    present: boolean;
    count: number;
    codecs: string[];
  };
}

export type DeliveryMediaProbeResult =
  | { status: "available"; facts: DeliveryMediaFacts; cached: boolean }
  | { status: "unavailable" | "unknown"; error: DeliveryMediaProbeError; cached: false };

export interface ProbeDeliveryMediaInput {
  mediaPath: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  runCommand?: FfmpegCommandRunner;
  /** Stable source fingerprint for injected runners or already-fingerprinted media. */
  sourceFingerprint?: string;
}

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

interface RawProbeDocument {
  streams?: RawProbeStream[];
  format?: {
    format_name?: unknown;
    duration?: unknown;
    bit_rate?: unknown;
    tags?: Record<string, unknown>;
  };
}

class ProbeExecutionError extends Error {
  constructor(readonly code: DeliveryMediaProbeErrorCode) {
    super(code);
    this.name = "ProbeExecutionError";
  }
}

const probeCache = new Map<string, DeliveryMediaFacts>();

export function clearDeliveryMediaProbeCache(): void {
  probeCache.clear();
}

function cachedFacts(key: string): DeliveryMediaFacts | undefined {
  const facts = probeCache.get(key);
  if (!facts) return undefined;
  probeCache.delete(key);
  probeCache.set(key, facts);
  return facts;
}

function rememberFacts(key: string, facts: DeliveryMediaFacts): void {
  probeCache.set(key, facts);
  if (probeCache.size <= MAX_CACHE_ENTRIES) return;
  const oldestKey = probeCache.keys().next().value;
  if (typeof oldestKey === "string") probeCache.delete(oldestKey);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nonNegativeNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function positiveInteger(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function textValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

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

function normalizedRotation(stream: RawProbeStream): number | null {
  const sideDataRotation = stream.side_data_list
    ?.map((entry) => finiteNumber(entry.rotation))
    .find((value): value is number => value !== null);
  const rotation = sideDataRotation ?? finiteNumber(stream.tags?.rotate);
  if (rotation === null) return null;
  const normalized = ((rotation % 360) + 360) % 360;
  return normalized > 180 ? normalized - 360 : normalized;
}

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

function commandStdout(result: FfmpegCommandResult | unknown): string {
  if (!result || typeof result !== "object") throw new ProbeExecutionError("probe_output_invalid");
  const stdout = (result as FfmpegCommandResult).stdout;
  if (typeof stdout !== "string" || !stdout.trim()) {
    throw new ProbeExecutionError("probe_output_invalid");
  }
  return stdout;
}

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

function resultForError(code: DeliveryMediaProbeErrorCode): DeliveryMediaProbeResult {
  const classification =
    code === "ffprobe_unavailable" || code === "media_unavailable" ? "unavailable" : "unknown";
  return { status: classification, error: { code, classification }, cached: false };
}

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

async function runInjectedCommand(
  runner: FfmpegCommandRunner,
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
    return await Promise.race([runner("ffprobe", args), boundary]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }
}

async function runDefaultCommand(
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<FfmpegCommandResult | unknown> {
  if (signal?.aborted) throw new ProbeExecutionError("probe_cancelled");
  const timeout = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    return await execFile("ffprobe", args, {
      windowsHide: true,
      signal: combinedSignal,
      maxBuffer: MAX_BUFFER_BYTES,
    });
  } catch (error) {
    if (signal?.aborted) throw new ProbeExecutionError("probe_cancelled");
    if (timeout.aborted) throw new ProbeExecutionError("probe_timeout");
    throw error;
  }
}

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
    ? await runInjectedCommand(input.runCommand, args, timeoutMs, input.signal)
    : await runDefaultCommand(args, timeoutMs, input.signal);
  return parseProbeOutput(commandStdout(result));
}

/** Reads normalized media facts. Unknown or unavailable probes are never returned as success. */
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

  const cached = cachedFacts(key);
  if (cached) {
    return { status: "available", facts: cached, cached: true };
  }

  try {
    const facts = await readFacts(input, timeoutMs);
    rememberFacts(key, facts);
    return { status: "available", facts, cached: false };
  } catch (error) {
    return resultForError(errorCode(error, input.signal));
  }
}
