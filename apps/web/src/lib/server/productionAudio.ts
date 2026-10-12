/**
 * 交付物的音轨与字幕准备（H-02）：从已生成的候选媒体里找出音频，产出音轨清单与字幕。
 *
 * 数据通道：候选媒体（`GenerationCandidate`，本地文件或 provider 远端 URL）→ `ffprobe` 探测 →
 * 本模块 → `AudioTrackArtifact` / `SubtitleCue` → 时间线与渲染。
 * 边界：不混音、不做音轨分离，也不合成语音；不假设存在独立的音轨素材，实际也没有做音轨分离。
 * 有原生音频（视频文件自带的音轨）时直接把视频文件当作音轨路径交出，由合成器自己从视频里
 * 读音频；没有音频就记一条 `AudioGap`，不拿别的东西顶替。
 * 不变量：
 *   1. 字幕按 `AudioPlan.lines` 的顺序串行排布，时长是估出来的，不读视频里的真实语音时间轴；
 *      每条字幕是半开区间 `[startMs, endMs)`。
 *   2. 不得在生产节点图里创建 `tts_generation` 或 `voice_binding` 节点（入口保持 `legacyOnly`）。
 *      对白镜头的 TTS 先行（U1，2026-10-12）只在视频轨主路径内调用，不经过本文件，也不恢复节点图入口。
 * `generated_with_audio` 终态保证媒体含原生音轨，判定依据见 `packages/shared/src/productionMedia.ts`
 * 的 `GenerationOutcomeSchema`。
 * 遗留：本文件目前只有 `productionAudio.test.ts` 引用，E-06 的 `production_operation` 链路
 * 走 `productionWorkerServices` 的端口，不经过这里。
 *
 * @see docs/designs/2026-09-11-原生音画节点制作重塑.md（§节点类型：旧 TTS/绑定节点标记 `legacyOnly`）
 */

import { stat } from "node:fs/promises";
import type { CreativePlan, ProductionResult } from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";
import { probeDeliveryMedia } from "./deliveryMediaProbe";
import { evaluateMediaTechnicalProbe } from "./productionQualityService";
import type { GenerationCandidate } from "./productionQualityService";

// ── 类型 ─────────────────────────────────────────────────────────────────────

/** 一行待配音台词；`AudioPlan.lines` 的顺序就是字幕顺序。 */
export interface AudioPlanLine {
  lineId: string;
  speakerId: string;
  text: string;
  language: string;
}

/** 一条配乐或音效，`source` 必须是本地可读文件；远端 URL 会被当成缺源。 */
export interface AudioPlanMusicTrack {
  trackId: string;
  kind: "bgm" | "sfx";
  source?: string;
  /** 曲目时长，单位 ms；`source` 缺失时不会用到。 */
  durationMs: number;
}

/** 一次音频准备的输入：台词与配乐清单。 */
export interface AudioPlan {
  lines: AudioPlanLine[];
  musicTracks: AudioPlanMusicTrack[];
}

/** 一条可参与合成的时间线音轨。 */
export interface AudioTrackArtifact {
  /** 音轨标识；原生音频为 `native_<候选 id>`，TTS 为 `tts_<台词 id>`，配乐沿用 `trackId`。 */
  trackId: string;
  /** 宿主文件系统路径；原生音频这里指向视频文件本身。 */
  path: string;
  /** 音轨时长，单位 ms；探测不到时取候选记录值或估算值。 */
  durationMs: number;
}

/** 一条字幕；时间区间是 `[startMs, endMs)`，单位 ms。 */
export interface SubtitleCue {
  lineId: string;
  startMs: number;
  endMs: number;
  text: string;
}

/** 本次准备产出的全部音频物料。 */
export interface AudioArtifacts {
  audioTracks: AudioTrackArtifact[];
  subtitles: SubtitleCue[];
}

/** 缺料记录；调用方据此决定补料或降级，而不是把空音轨当成功。 */
export interface AudioGap {
  kind: "missing_native_audio" | "tts_unavailable" | "music_track_missing";
  trackId?: string;
  lineId?: string;
  description: string;
}

/** 准备结果：`artifacts` 是已拿到的物料，`gaps` 是没拿到的部分。 */
export interface AudioPreparationResult {
  artifacts: AudioArtifacts;
  gaps: AudioGap[];
}

// ── 常量 ─────────────────────────────────────────────────────────────────────

/** 估字幕时用的朗读速度，单位「字符/秒」；只是排版估算，不是 provider 的计费或时长口径。 */
const DEFAULT_CHARS_PER_SECOND = 12;

/** 字幕最短展示时长，单位 ms；`productionAudio.test.ts` 按 800 断言下限。 */
const MIN_SUBTITLE_DURATION_MS = 800;

/** 字幕最长展示时长，单位 ms；测试按 6000 断言上限，超过就得拆句。 */
const MAX_SUBTITLE_DURATION_MS = 6000;

/** 可当 TTS 音源的文件扩展名白名单，小写比较；只认扩展名，不校验文件头。 */
const TTS_AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".aac", ".m4a"]);

// ── 内部函数 ─────────────────────────────────────────────────────────────────

/** 当前时间戳，单位 ms。 */
function nowMs(): number {
  return Date.now();
}

/**
 * 按字符数估字幕时长：字符数 ÷ {@link DEFAULT_CHARS_PER_SECOND} 得秒，四舍五入到 ms，
 * 再夹到 800～6000 ms。中英文按同样的字符权重，所以只是显示时长的近似值。
 */
function estimateSubtitleDuration(text: string): number {
  const charCount = text.length;
  const estimatedSec = charCount / DEFAULT_CHARS_PER_SECOND;
  const estimatedMs = Math.round(estimatedSec * 1000);
  return Math.max(MIN_SUBTITLE_DURATION_MS, Math.min(estimatedMs, MAX_SUBTITLE_DURATION_MS));
}

/** 按扩展名判断是否 TTS 音源；无扩展名或扩展名不在白名单时返回 false。 */
function isAudioFile(path: string): boolean {
  const ext = path.toLowerCase().slice(path.lastIndexOf("."));
  return TTS_AUDIO_EXTENSIONS.has(ext);
}

/**
 * 判断候选媒体是否带可用的原生音频，供旧流程做布尔判断。
 *
 * 判定顺序：`hasAudio === false` 直接否掉；`hasAudio === true` 直接认（provider 返回的远端结果
 * 本地探测不了，也按它说的算）；音频类型直接算有；本地文件用 `ffprobe` 探；其余一律 false。
 * 探测抛错按「没有音频」处理，不向外抛。
 */
async function hasNativeAudio(candidate: GenerationCandidate): Promise<boolean> {
  // 显式 false 是权威结论；显式 true 在 file 探测不到时也采信 provider 的说法。
  if (candidate.hasAudio === false) return false;
  if (candidate.hasAudio === true) return true;

  // 音频文件本身就有音频，不用探。
  if (candidate.mediaType === "audio") return true;

  // 本地文件才探得动。
  if (candidate.location.kind === "local_path") {
    try {
      const probe = await evaluateMediaTechnicalProbe(candidate.location.value, "video");
      if (probe.ok && probe.value.exists) {
        return probe.value.hasAudioTrack ?? false;
      }
    } catch {
      // 探测不可用（ffprobe 缺失等）：按没有音频处理。
    }
  }

  return false;
}

// ── 对外接口 ─────────────────────────────────────────────────────────────────

/**
 * 探测候选媒体的原生音频，除布尔值外还带回采样率与声道数供质量评估使用。
 *
 * 与 {@link hasNativeAudio} 的区别：这里返回明细，且只在本地文件上真探；音频类型与
 * 「provider 标了 `hasAudio: true` 的远端结果」都不探测，`sampleRate`/`channels` 给
 * `null`（表示没测到，不是 0），时长取候选记录值。探不到时回落到候选自身的 `hasAudio`。
 */
export async function detectNativeAudio(candidate: GenerationCandidate): Promise<{
  hasAudio: boolean;
  audioTrackInfo: { durationMs: number; sampleRate: number | null; channels: number | null } | null;
}> {
  // 音频文件天然「有音频」，但没有流信息可报。
  if (candidate.mediaType === "audio") {
    return {
      hasAudio: true,
      audioTrackInfo: {
        durationMs: candidate.durationMs ?? 0,
        sampleRate: null,
        channels: null,
      },
    };
  }

  // provider 明确标记了 hasAudio 的远端结果采信其标记，本地探不了。
  if (candidate.hasAudio === true && candidate.location.kind !== "local_path") {
    return {
      hasAudio: true,
      audioTrackInfo: {
        durationMs: candidate.durationMs ?? 0,
        sampleRate: null,
        channels: null,
      },
    };
  }

  if (candidate.hasAudio === false) {
    return { hasAudio: false, audioTrackInfo: null };
  }

  // 本地文件用 ffprobe 探，`sampleRateHz`/`channels` 探不到就是 null。
  if (candidate.location.kind === "local_path") {
    try {
      const probe = await probeDeliveryMedia({ mediaPath: candidate.location.value });
      if (probe.status === "available") {
        const audioFacts = probe.facts.audio;
        const hasAudio = audioFacts.present;
        return {
          hasAudio,
          audioTrackInfo: hasAudio
            ? {
                durationMs: Math.round((probe.facts.durationSec ?? 0) * 1000),
                sampleRate: audioFacts.sampleRateHz,
                channels: audioFacts.channels,
              }
            : null,
        };
      }
    } catch {
      // ffprobe 不可用或文件读不了：回落到候选自己的标记。
    }
  }

  // 兜底：采信候选自带的 hasAudio 标记。
  return {
    hasAudio: candidate.hasAudio ?? false,
    audioTrackInfo: candidate.hasAudio
      ? { durationMs: candidate.durationMs ?? 0, sampleRate: null, channels: null }
      : null,
  };
}

/**
 * 取候选的原生音轨路径与时长。
 *
 * 当前实现不真的抽轨道，也不产出 WAV：直接返回候选自己的路径——音频文件返回它自己，
 * 带原生音频的视频返回视频文件，让合成器从视频里读音频。没有原生音频时返回 `null`
 * （表示「没有音轨」，不是出错）。抽成独立 WAV 以便单独混音留待后续。
 */
export async function extractAudioTrack(
  candidate: GenerationCandidate,
): Promise<{ path: string; durationMs: number } | null> {
  if (candidate.mediaType === "audio") {
    return {
      path: candidate.location.value,
      durationMs: candidate.durationMs ?? 0,
    };
  }

  const detection = await detectNativeAudio(candidate);
  if (!detection.hasAudio) return null;

  // 视频里的音轨由合成器直接读：把视频路径交出去，时间线就知道去哪找画面和声音。
  return {
    path: candidate.location.value,
    durationMs: detection.audioTrackInfo?.durationMs ?? candidate.durationMs ?? 0,
  };
}

/**
 * 按最低要求评估原生音轨质量：音轨存在、时长不低于视频时长的 80%、采样率不低于 22050 Hz。
 *
 * 返回三态：`pass` 为真表示三项都过；`uncertain` 为真表示结论不可靠（远端文件探不了、
 * ffprobe 不可用或探测抛错），此时 `pass` 也是 false，调用方不能当成「确定不合格」；
 * `reasons` 是给上层判定的错误标识串（英文常量形态），不是给用户看的文案。
 * 本地文件探测不可用或抛错时直接返回，不再回落到候选标记。
 */
export async function assessAudioQuality(candidate: GenerationCandidate): Promise<{
  pass: boolean;
  uncertain: boolean;
  reasons: string[];
  audioTrackInfo: { durationMs: number; sampleRate: number | null; channels: number | null } | null;
}> {
  const reasons: string[] = [];

  // 先试 ffprobe，拿得到就用探到的时长/采样率/声道。
  let durationMs = candidate.durationMs ?? 0;
  let sampleRate: number | null = null;
  let channels: number | null = null;
  let hasAudio = false;

  if (candidate.location.kind === "local_path") {
    try {
      const probe = await probeDeliveryMedia({ mediaPath: candidate.location.value });
      if (probe.status === "available") {
        const audioFacts = probe.facts.audio;
        hasAudio = audioFacts.present;
        durationMs = Math.round((probe.facts.durationSec ?? 0) * 1000);
        sampleRate = audioFacts.sampleRateHz;
        channels = audioFacts.channels;
      } else {
        return {
          pass: false,
          uncertain: true,
          reasons: ["ffprobe_unavailable"],
          audioTrackInfo: null,
        };
      }
    } catch {
      return {
        pass: false,
        uncertain: true,
        reasons: ["probe_failed"],
        audioTrackInfo: null,
      };
    }
  } else {
    // 远端文件探不了，只能采信候选标记：没音频是确定失败，有音频也只能算不确定。
    hasAudio = candidate.hasAudio ?? false;
    durationMs = candidate.durationMs ?? 0;
    if (!hasAudio) {
      return {
        pass: false,
        uncertain: false,
        reasons: ["no_audio_track"],
        audioTrackInfo: null,
      };
    }
    return {
      pass: false,
      uncertain: true,
      reasons: ["remote_file_cannot_be_probed"],
      audioTrackInfo: null,
    };
  }

  // 检查一：音轨存在。
  if (!hasAudio) {
    reasons.push("no_audio_track");
    return {
      pass: false,
      uncertain: false,
      reasons,
      audioTrackInfo: null,
    };
  }

  // 检查二：音轨时长与视频时长对齐，允许 20% 偏差（0.8 倍是下限）。
  const videoDurationMs = candidate.durationMs ?? durationMs;
  if (durationMs < videoDurationMs * 0.8) {
    reasons.push(`audio_duration_too_short: audio=${durationMs}ms, video=${videoDurationMs}ms`);
  }

  // 检查三：采样率下限 22050 Hz，低于此语音/音乐已不易听清；探测不到就不判。
  if (sampleRate !== null && sampleRate < 22050) {
    reasons.push(`sample_rate_too_low: ${sampleRate}Hz, minimum_22050Hz`);
  }

  const pass = reasons.length === 0;
  return {
    pass,
    uncertain: false,
    reasons,
    audioTrackInfo: pass
      ? { durationMs, sampleRate, channels }
      : { durationMs, sampleRate, channels },
  };
}

/**
 * 为交付物准备音轨与字幕，返回拿到的物料和缺口。
 *
 * 新流程（候选里存在原生音频，判定见循环前的 `isNativeAudioWorkflow`）：
 * 逐条台词找带原生音频的视频候选，直接登记一条音轨，不回落到 TTS，也不补音频空档。
 * 旧流程（整批候选都没有原生音频）：原生音频缺失时再看有没有可用的 TTS/语音音频候选。
 * 两种流程都按 `audioPlan.lines` 顺序产出字幕，缺料只记 `AudioGap` 不算失败。
 *
 * 失败语义：只有入参缺失（`plan`、`audioPlan`、`candidates` 为空）才返回 `invalid_input`；
 * 媒体缺失一律返回 ok + `gaps`，由调用方决定补料或降级。
 */
export async function prepareAudio(
  plan: CreativePlan,
  audioPlan: AudioPlan,
  candidates: GenerationCandidate[],
): Promise<ProductionResult<AudioPreparationResult>> {
  if (!plan) {
    return productionError("invalid_input", "plan_required", { recoverable: false });
  }

  if (!audioPlan) {
    return productionError("invalid_input", "audio_plan_required", { recoverable: false });
  }

  if (!candidates || candidates.length === 0) {
    return productionError("invalid_input", "at_least_one_candidate_required", {
      recoverable: false,
    });
  }

  const videoCandidates = candidates.filter((c) => c.mediaType === "video");
  const audioCandidates = candidates.filter((c) => c.mediaType === "audio");

  const audioTracks: AudioTrackArtifact[] = [];
  const subtitles: SubtitleCue[] = [];
  const gaps: AudioGap[] = [];
  // 同一视频的原生音轨只登记一次：它就是那整段视频的声音，不是某句台词的。
  const nativeTrackIds = new Set<string>();

  // 只要有一个视频候选带原生音频，就按原生音频流程走，完全不碰 TTS。
  let isNativeAudioWorkflow = false;
  for (const vc of videoCandidates) {
    if (await hasNativeAudio(vc)) {
      isNativeAudioWorkflow = true;
      break;
    }
  }

  // 字幕游标，单位 ms：按台词顺序累加估出的时长，与视频真实时间轴无关。
  let cumulativeMs = 0;

  for (const line of audioPlan.lines) {
    let usedNativeAudio = false;

    for (const videoCandidate of videoCandidates) {
      const nativeAvail = await hasNativeAudio(videoCandidate);
      if (nativeAvail) {
        // 原生音轨属于整段视频而不是某句台词；按行重复登记会让同一路声音在混音里叠加。
        const trackId = `native_${videoCandidate.candidateId}`;
        if (!nativeTrackIds.has(trackId)) {
          audioTracks.push({
            trackId,
            path: videoCandidate.location.value,
            // 候选没记时长时兜底 5 秒，只影响时间线占位。
            durationMs: videoCandidate.durationMs ?? 5000,
          });
          nativeTrackIds.add(trackId);
        }
        usedNativeAudio = true;

        const durationMs = estimateSubtitleDuration(line.text);
        subtitles.push({
          lineId: line.lineId,
          startMs: cumulativeMs,
          endMs: cumulativeMs + durationMs,
          text: line.text,
        });
        cumulativeMs += durationMs;
        break;
      }
    }

    if (!usedNativeAudio) {
      // 原生音频流程里缺就是缺：不再找 TTS，只记缺口并照常排字幕。
      if (isNativeAudioWorkflow) {
        gaps.push({
          kind: "missing_native_audio",
          lineId: line.lineId,
          description: `Native audio track missing for line ${line.lineId}: "${line.text.slice(0, 50)}" — no TTS fallback in native audio workflow`,
        });

        const durationMs = estimateSubtitleDuration(line.text);
        subtitles.push({
          lineId: line.lineId,
          startMs: cumulativeMs,
          endMs: cumulativeMs + durationMs,
          text: line.text,
        });
        cumulativeMs += durationMs;
        continue;
      }

      // 旧流程：找一条本地可读、扩展名在白名单里的音频候选当 TTS。
      let foundTts = false;
      for (const audioCandidate of audioCandidates) {
        let sourceAvailable = false;
        if (isAudioFile(audioCandidate.location.value)) {
          if (audioCandidate.location.kind === "local_path") {
            try {
              sourceAvailable = (await stat(audioCandidate.location.value)).isFile();
            } catch {
              sourceAvailable = false;
            }
          } else {
            // 远端结果必须先落盘才能混音；把 URL 当本地 ffmpeg 输入会先给出「就绪」的
            // 假结果，直到渲染阶段才失败。
            sourceAvailable = false;
          }
        }
        if (sourceAvailable) {
          const ttsTrackId = `tts_${line.lineId}`;
          audioTracks.push({
            trackId: ttsTrackId,
            path: audioCandidate.location.value,
            durationMs: audioCandidate.durationMs ?? estimateSubtitleDuration(line.text),
          });
          foundTts = true;

          const durationMs = estimateSubtitleDuration(line.text);
          subtitles.push({
            lineId: line.lineId,
            startMs: cumulativeMs,
            endMs: cumulativeMs + durationMs,
            text: line.text,
          });
          cumulativeMs += durationMs;
          break;
        }
      }

      if (!foundTts) {
        gaps.push({
          kind: "missing_native_audio",
          lineId: line.lineId,
          description: `No native audio or TTS available for line ${line.lineId}: "${line.text.slice(0, 50)}"`,
        });

        // 没有声音也排字幕：字幕是文字层，不依赖音轨。
        const durationMs = estimateSubtitleDuration(line.text);
        subtitles.push({
          lineId: line.lineId,
          startMs: cumulativeMs,
          endMs: cumulativeMs + durationMs,
          text: line.text,
        });
        cumulativeMs += durationMs;
      }
    }
  }

  // 配乐只认本地已有文件；缺失、不是文件、没给 source 都记缺口，不阻塞其它音轨。
  for (const track of audioPlan.musicTracks) {
    if (track.source) {
      try {
        const stats = await stat(track.source);
        if (stats.isFile()) {
          audioTracks.push({
            trackId: track.trackId,
            path: track.source,
            durationMs: track.durationMs,
          });
        } else {
          gaps.push({
            kind: "music_track_missing",
            trackId: track.trackId,
            description: `Music track source not found or not a file: ${track.source}`,
          });
        }
      } catch {
        gaps.push({
          kind: "music_track_missing",
          trackId: track.trackId,
          description: `Music track source unavailable: ${track.source}`,
        });
      }
    } else {
      gaps.push({
        kind: "music_track_missing",
        trackId: track.trackId,
        description: `Music track ${track.trackId} has no source specified`,
      });
    }
  }

  // 一条音轨都没拿到也算成功：物料是空的、缺口是满的，判断留给调用方。
  if (audioTracks.length === 0 && gaps.length > 0) {
    return productionOk({
      artifacts: { audioTracks: [], subtitles },
      gaps,
    });
  }

  return productionOk({
    artifacts: { audioTracks, subtitles },
    gaps,
  });
}
