import { stat } from "node:fs/promises";
import type { CreativePlan, ProductionResult } from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";
import { evaluateMediaTechnicalProbe } from "./productionQualityService";
import type { GenerationCandidate } from "./productionQualityService";
import { probeDeliveryMedia } from "./deliveryMediaProbe";

/**
 * H-02 — Audio production service.
 *
 * Prepares audio tracks and subtitles for a deliverable.
 * Handles native audio passthrough, TTS replacement, and mixing.
 * Does NOT assume independent stems exist or perform unverified separation.
 *
 * ## Native audio workflow (new projects)
 * Models like MiniMax H3 and Seedance 2.5 generate video WITH embedded audio
 * in a single pass. When native audio is detected via ffprobe, the service
 * extracts the audio track and creates AudioTrackArtifacts directly — no
 * TTS fallback, no voice generation, no audio gap filling.
 *
 * ## Legacy workflow (old projects)
 * Projects using TTS/voice files, separate audio candidates, or the old
 * "audio gap" generation path are still read and supported for backward
 * compatibility. New production graphs must NOT create tts_generation or
 * voice_binding nodes (design §节点类型).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AudioPlanLine {
  lineId: string;
  speakerId: string;
  text: string;
  language: string;
}

export interface AudioPlanMusicTrack {
  trackId: string;
  kind: "bgm" | "sfx";
  source?: string;
  durationMs: number;
}

export interface AudioPlan {
  lines: AudioPlanLine[];
  musicTracks: AudioPlanMusicTrack[];
}

export interface AudioTrackArtifact {
  trackId: string;
  path: string;
  durationMs: number;
}

export interface SubtitleCue {
  lineId: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface AudioArtifacts {
  audioTracks: AudioTrackArtifact[];
  subtitles: SubtitleCue[];
}

export interface AudioGap {
  kind: "missing_native_audio" | "tts_unavailable" | "music_track_missing";
  trackId?: string;
  lineId?: string;
  description: string;
}

export interface AudioPreparationResult {
  artifacts: AudioArtifacts;
  gaps: AudioGap[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default reading speed for subtitle duration estimation (characters per second). */
const DEFAULT_CHARS_PER_SECOND = 12;

/** Minimum subtitle display duration in ms. */
const MIN_SUBTITLE_DURATION_MS = 800;

/** Maximum subtitle display duration in ms. */
const MAX_SUBTITLE_DURATION_MS = 6000;

/** Supported TTS audio formats. */
const TTS_AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".aac", ".m4a"]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function nowMs(): number {
  return Date.now();
}

function estimateSubtitleDuration(text: string): number {
  const charCount = text.length;
  const estimatedSec = charCount / DEFAULT_CHARS_PER_SECOND;
  const estimatedMs = Math.round(estimatedSec * 1000);
  return Math.max(MIN_SUBTITLE_DURATION_MS, Math.min(estimatedMs, MAX_SUBTITLE_DURATION_MS));
}

function isAudioFile(path: string): boolean {
  const ext = path.toLowerCase().slice(path.lastIndexOf("."));
  return TTS_AUDIO_EXTENSIONS.has(ext);
}

/**
 * Check if a candidate has native audio that can be used.
 * For video candidates, checks hasAudio flag or probes the file.
 */
async function hasNativeAudio(candidate: GenerationCandidate): Promise<boolean> {
  // An explicit false is authoritative.  An explicit true is usable for a
  // provider result even when the provider URL cannot be probed locally.
  if (candidate.hasAudio === false) return false;
  if (candidate.hasAudio === true) return true;

  // If it's a direct audio file, it has audio
  if (candidate.mediaType === "audio") return true;

  // If we can probe it, do so
  if (candidate.location.kind === "local_path") {
    try {
      const probe = await evaluateMediaTechnicalProbe(candidate.location.value, "video");
      if (probe.ok && probe.value.exists) {
        return probe.value.hasAudioTrack ?? false;
      }
    } catch {
      // Probe unavailable — return false
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Detect whether a candidate has a native audio track by probing the media
 * file with ffprobe. Returns detailed audio info when available.
 *
 * Unlike hasNativeAudio (which is a simple boolean check for the older
 * prepareAudio flow), this function also returns sample rate and channel
 * count for quality assessment.
 */
export async function detectNativeAudio(
  candidate: GenerationCandidate,
): Promise<{
  hasAudio: boolean;
  audioTrackInfo: { durationMs: number; sampleRate: number | null; channels: number | null } | null;
}> {
  // Direct audio files trivially "have audio"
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

  // Explicit hasAudio flags from provider responses are authoritative when
  // the file cannot be probed locally (e.g. remote URLs).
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

  // Probe local files with ffprobe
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
      // ffprobe unavailable or file unreadable — fall back to candidate flags
    }
  }

  // Last resort: trust the candidate's own hasAudio flag
  return {
    hasAudio: candidate.hasAudio ?? false,
    audioTrackInfo: candidate.hasAudio
      ? { durationMs: candidate.durationMs ?? 0, sampleRate: null, channels: null }
      : null,
  };
}

/**
 * Extract the audio track from a video file that has native audio.
 * Returns the path to the extracted audio file (WAV format) or null if
 * extraction fails.
 *
 * In the current implementation this returns the original video path when
 * native audio is present, since the compositor can read audio directly
 * from the video file. A future enhancement may extract to a standalone
 * WAV file for independent mixing.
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

  // For video files with native audio, the compositor reads the audio
  // track directly from the video file. Return the video path so the
  // timeline knows where to find both video and audio.
  return {
    path: candidate.location.value,
    durationMs: detection.audioTrackInfo?.durationMs ?? candidate.durationMs ?? 0,
  };
}

/**
 * Assess the quality of a native audio track against minimum requirements.
 *
 * Checks performed:
 * 1. Audio stream exists in the candidate
 * 2. Audio duration is at least 80% of the video duration
 * 3. Sample rate >= 22050 Hz (minimum for intelligible speech/music)
 *
 * Returns pass/fail/uncertain with specific reasons.
 */
export async function assessAudioQuality(
  candidate: GenerationCandidate,
): Promise<{
  pass: boolean;
  uncertain: boolean;
  reasons: string[];
  audioTrackInfo: { durationMs: number; sampleRate: number | null; channels: number | null } | null;
}> {
  const reasons: string[] = [];

  // Try to get detailed audio info via ffprobe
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
    // Remote file — use candidate flags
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
    // Can't fully assess remote files — uncertain but not failing
    return {
      pass: false,
      uncertain: true,
      reasons: ["remote_file_cannot_be_probed"],
      audioTrackInfo: null,
    };
  }

  // Check 1: Audio stream exists
  if (!hasAudio) {
    reasons.push("no_audio_track");
    return {
      pass: false,
      uncertain: false,
      reasons,
      audioTrackInfo: null,
    };
  }

  // Check 2: Duration matches video (allowing 20% tolerance)
  const videoDurationMs = candidate.durationMs ?? durationMs;
  if (durationMs < videoDurationMs * 0.8) {
    reasons.push(
      `audio_duration_too_short: audio=${durationMs}ms, video=${videoDurationMs}ms`,
    );
  }

  // Check 3: Sample rate >= 22050 Hz
  if (sampleRate !== null && sampleRate < 22050) {
    reasons.push(
      `sample_rate_too_low: ${sampleRate}Hz, minimum_22050Hz`,
    );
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
 * Prepare audio tracks and subtitles for a deliverable.
 *
 * Strategy (new workflow):
 * 1. Detect native audio tracks on video candidates via ffprobe.
 * 2. When native audio exists for a dialogue section, create
 *    AudioTrackArtifact directly from the video file.
 * 3. No TTS fallback, no voice generation, no audio gap autofill.
 *
 * Strategy (legacy workflow):
 * 1. For each dialogue line, check if native audio exists on the video candidate.
 * 2. If native audio exists, use it directly.
 * 3. If native audio is missing, check for TTS/voice audio candidates.
 * 4. For music tracks, verify source files exist or mark gap.
 * 5. Build subtitle cues with estimated timing.
 *
 * Returns both artifacts (what is available) and gaps (what is missing).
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

  // Build a lookup of candidates by media type
  const videoCandidates = candidates.filter((c) => c.mediaType === "video");
  const audioCandidates = candidates.filter((c) => c.mediaType === "audio");

  const audioTracks: AudioTrackArtifact[] = [];
  const subtitles: SubtitleCue[] = [];
  const gaps: AudioGap[] = [];
  const nativeTrackIds = new Set<string>();

  // --- Detect if this is a native-audio workflow ---
  // A workflow is "native audio" when at least one video candidate has
  // nativeAudio=true or generated_with_audio state (which implies native audio).
  // In native-audio mode, we skip TTS/voice fallback entirely.
  let isNativeAudioWorkflow = false;
  for (const vc of videoCandidates) {
    if ((vc as Record<string, unknown>).nativeAudio === true) {
      isNativeAudioWorkflow = true;
      break;
    }
  }

  // --- Process dialogue lines ---
  let cumulativeMs = 0;

  for (const line of audioPlan.lines) {
    // Try to find native audio for this line from video candidates
    let usedNativeAudio = false;

    for (const videoCandidate of videoCandidates) {
      const nativeAvail = await hasNativeAudio(videoCandidate);
      if (nativeAvail) {
        // Native audio belongs to the source video, rather than to an
        // individual dialogue line.  Reusing it once per line would duplicate
        // the same stream in the final mix and amplify the dialogue.
        const trackId = `native_${videoCandidate.candidateId}`;
        if (!nativeTrackIds.has(trackId)) {
          // When nativeAudio is explicitly flagged, attach the audio track info
          audioTracks.push({
            trackId,
            path: videoCandidate.location.value,
            durationMs: videoCandidate.durationMs ?? 5000,
          });
          nativeTrackIds.add(trackId);
        }
        usedNativeAudio = true;

        // Add subtitle cue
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
      // Native audio workflow: report gap, no TTS fallback
      if (isNativeAudioWorkflow) {
        gaps.push({
          kind: "missing_native_audio",
          lineId: line.lineId,
          description: `Native audio track missing for line ${line.lineId}: "${line.text.slice(0, 50)}" — no TTS fallback in native audio workflow`,
        });

        // Still create subtitle cue with estimated timing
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

      // Legacy workflow: check if direct audio candidates exist for TTS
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
            // Remote provider results need to be persisted before they can be
            // mixed.  Treating a URL as a local ffmpeg input creates a false
            // ready result and fails much later in rendering.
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
        // No native audio and no TTS available — record gap
        gaps.push({
          kind: "missing_native_audio",
          lineId: line.lineId,
          description: `No native audio or TTS available for line ${line.lineId}: "${line.text.slice(0, 50)}"`,
        });

        // Still create subtitle cue with estimated timing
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

  // --- Process music tracks ---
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

  // If everything is missing, return a clear gap result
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
