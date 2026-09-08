import { stat } from "node:fs/promises";
import type {
  CreativePlan,
  ProductionResult,
} from "@markartland/shared";
import { productionError, productionOk } from "@markartland/shared";
import { evaluateMediaTechnicalProbe } from "./productionQualityService";
import type { GenerationCandidate } from "./productionQualityService";

/**
 * H-02 — Audio production service.
 *
 * Prepares audio tracks and subtitles for a deliverable.
 * Handles native audio passthrough, TTS replacement, and mixing.
 * Does NOT assume independent stems exist or perform unverified separation.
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
 * Prepare audio tracks and subtitles for a deliverable.
 *
 * Strategy:
 * 1. For each dialogue line, check if native audio exists on the video candidate.
 * 2. If native audio exists, use it directly (align subtitle timing to scene).
 * 3. If native audio is missing, mark as TTS replacement needed.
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
      // Check if direct audio candidates exist for TTS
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
