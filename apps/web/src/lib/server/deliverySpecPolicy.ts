import type {
  DeliveryMediaFacts,
  DeliveryMediaProbeResult,
  MediaRatioFacts,
} from "./deliveryMediaProbe";

export const DELIVERY_SPEC_CHECK_STATUSES = ["pass", "fail", "unchecked"] as const;

export type DeliverySpecCheckStatus = (typeof DELIVERY_SPEC_CHECK_STATUSES)[number];

export interface DeliverySpecRange {
  min?: number;
  max?: number;
}

export interface DeliverySpecTarget {
  value: number;
  tolerance?: number;
}

export interface DeliverySpecResolution {
  width: DeliverySpecRange;
  height: DeliverySpecRange;
}

export interface DeliverySpecRatio {
  value: number;
  tolerance?: number;
}

export interface DeliverySubtitleCue {
  startSec: number;
  endSec: number;
}

export interface DeliverySpecProfile {
  /** Stable policy identity persisted with a delivery gate run. */
  id: string;
  version: string;
  container?: readonly string[];
  durationSec?: DeliverySpecRange | DeliverySpecTarget;
  bitrateBps?: DeliverySpecRange;
  video?: {
    required?: boolean;
    codecs?: readonly string[];
    pixelFormats?: readonly string[];
    resolution?: DeliverySpecResolution;
    framesPerSecond?: DeliverySpecRange | DeliverySpecTarget;
    rotations?: readonly number[];
    sampleAspectRatio?: DeliverySpecRatio;
    displayAspectRatio?: DeliverySpecRatio;
    bitrateBps?: DeliverySpecRange;
  };
  audio?: {
    required?: boolean;
    codecs?: readonly string[];
    channels?: DeliverySpecRange;
    sampleRateHz?: DeliverySpecRange;
    bitrateBps?: DeliverySpecRange;
    integratedLufs?: DeliverySpecRange;
    truePeak?: DeliverySpecRange;
  };
  subtitles?: {
    required?: boolean;
    codecs?: readonly string[];
    validateCues?: boolean;
  };
}

export interface DeliverySpecCheck {
  id: string;
  status: DeliverySpecCheckStatus;
  ruleSource: string;
  expected: unknown;
  actual: unknown;
  detail?: string;
}

export interface DeliverySpecEvaluation {
  profileId: string;
  policyVersion: string;
  status: DeliverySpecCheckStatus;
  checks: DeliverySpecCheck[];
}

export interface EvaluateDeliverySpecInput {
  profile: DeliverySpecProfile;
  probe: DeliveryMediaProbeResult;
  /** Cue timing is intentionally supplied by the subtitle owner, not inferred from ffprobe. */
  subtitleCues?: readonly DeliverySubtitleCue[] | null;
}

type NumericRule = DeliverySpecRange | DeliverySpecTarget;

function check(
  id: string,
  status: DeliverySpecCheckStatus,
  ruleSource: string,
  expected: unknown,
  actual: unknown,
  detail?: string,
): DeliverySpecCheck {
  return { id, status, ruleSource, expected, actual, ...(detail ? { detail } : {}) };
}

function hasValue<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function normalizeTextValues(values: readonly string[]): string[] {
  return values.map((value) => value.trim().toLowerCase()).filter(Boolean);
}

function matchesAllowed(value: string | null, allowed: readonly string[]): DeliverySpecCheckStatus {
  if (!value) return "unchecked";
  return normalizeTextValues(allowed).includes(value.trim().toLowerCase()) ? "pass" : "fail";
}

function numericStatus(value: number | null, rule: NumericRule): DeliverySpecCheckStatus {
  if (!hasValue(value) || !Number.isFinite(value)) return "unchecked";
  if ("value" in rule) {
    const tolerance = rule.tolerance ?? 0;
    return Math.abs(value - rule.value) <= tolerance ? "pass" : "fail";
  }
  if (hasValue(rule.min) && value < rule.min) return "fail";
  if (hasValue(rule.max) && value > rule.max) return "fail";
  return "pass";
}

function resolutionStatus(
  value: DeliveryMediaFacts["video"]["resolution"],
  rule: DeliverySpecResolution,
): DeliverySpecCheckStatus {
  if (!value) return "unchecked";
  return numericStatus(value.width, rule.width) === "pass" &&
    numericStatus(value.height, rule.height) === "pass"
    ? "pass"
    : "fail";
}

function ratioStatus(
  value: MediaRatioFacts | null,
  rule: DeliverySpecRatio,
): DeliverySpecCheckStatus {
  if (!value) return "unchecked";
  return numericStatus(value.value, rule);
}

function aggregateStatus(checks: readonly DeliverySpecCheck[]): DeliverySpecCheckStatus {
  if (checks.some((candidate) => candidate.status === "fail")) return "fail";
  if (checks.some((candidate) => candidate.status === "unchecked")) return "unchecked";
  return "pass";
}

function addPresenceCheck(
  checks: DeliverySpecCheck[],
  id: string,
  ruleSource: string,
  required: boolean | undefined,
  present: boolean,
): void {
  if (required === undefined) return;
  checks.push(
    check(id, required === present ? "pass" : "fail", ruleSource, { required }, { present }),
  );
}

function evaluateVideo(
  profile: DeliverySpecProfile,
  facts: DeliveryMediaFacts,
): DeliverySpecCheck[] {
  const rule = profile.video;
  if (!rule) return [];
  const checks: DeliverySpecCheck[] = [];
  addPresenceCheck(
    checks,
    "video.presence",
    "profile.video.required",
    rule.required,
    facts.video.present,
  );
  if (rule.codecs) {
    checks.push(
      check(
        "video.codec",
        matchesAllowed(facts.video.codec, rule.codecs),
        "profile.video.codecs",
        rule.codecs,
        facts.video.codec,
      ),
    );
  }
  if (rule.pixelFormats) {
    checks.push(
      check(
        "video.pixel_format",
        matchesAllowed(facts.video.pixelFormat, rule.pixelFormats),
        "profile.video.pixelFormats",
        rule.pixelFormats,
        facts.video.pixelFormat,
      ),
    );
  }
  if (rule.resolution) {
    checks.push(
      check(
        "video.resolution",
        resolutionStatus(facts.video.resolution, rule.resolution),
        "profile.video.resolution",
        rule.resolution,
        facts.video.resolution,
      ),
    );
  }
  if (rule.framesPerSecond) {
    checks.push(
      check(
        "video.frames_per_second",
        numericStatus(facts.video.framesPerSecond, rule.framesPerSecond),
        "profile.video.framesPerSecond",
        rule.framesPerSecond,
        facts.video.framesPerSecond,
      ),
    );
  }
  if (rule.rotations) {
    const status = hasValue(facts.video.rotationDegrees)
      ? rule.rotations.includes(facts.video.rotationDegrees)
        ? "pass"
        : "fail"
      : "unchecked";
    checks.push(
      check(
        "video.rotation",
        status,
        "profile.video.rotations",
        rule.rotations,
        facts.video.rotationDegrees,
      ),
    );
  }
  if (rule.sampleAspectRatio) {
    checks.push(
      check(
        "video.sample_aspect_ratio",
        ratioStatus(facts.video.sampleAspectRatio, rule.sampleAspectRatio),
        "profile.video.sampleAspectRatio",
        rule.sampleAspectRatio,
        facts.video.sampleAspectRatio,
      ),
    );
  }
  if (rule.displayAspectRatio) {
    checks.push(
      check(
        "video.display_aspect_ratio",
        ratioStatus(facts.video.displayAspectRatio, rule.displayAspectRatio),
        "profile.video.displayAspectRatio",
        rule.displayAspectRatio,
        facts.video.displayAspectRatio,
      ),
    );
  }
  if (rule.bitrateBps) {
    checks.push(
      check(
        "video.bitrate",
        numericStatus(facts.video.bitrateBps, rule.bitrateBps),
        "profile.video.bitrateBps",
        rule.bitrateBps,
        facts.video.bitrateBps,
      ),
    );
  }
  return checks;
}

function evaluateAudio(
  profile: DeliverySpecProfile,
  facts: DeliveryMediaFacts,
): DeliverySpecCheck[] {
  const rule = profile.audio;
  if (!rule) return [];
  const checks: DeliverySpecCheck[] = [];
  addPresenceCheck(
    checks,
    "audio.presence",
    "profile.audio.required",
    rule.required,
    facts.audio.present,
  );
  const scalarRules: Array<[string, string, number | null, NumericRule | undefined]> = [
    ["audio.channels", "profile.audio.channels", facts.audio.channels, rule.channels],
    [
      "audio.sample_rate",
      "profile.audio.sampleRateHz",
      facts.audio.sampleRateHz,
      rule.sampleRateHz,
    ],
    ["audio.bitrate", "profile.audio.bitrateBps", facts.audio.bitrateBps, rule.bitrateBps],
    [
      "audio.integrated_lufs",
      "profile.audio.integratedLufs",
      facts.audio.loudness.integratedLufs,
      rule.integratedLufs,
    ],
    ["audio.true_peak", "profile.audio.truePeak", facts.audio.loudness.truePeak, rule.truePeak],
  ];
  if (rule.codecs) {
    checks.push(
      check(
        "audio.codec",
        matchesAllowed(facts.audio.codec, rule.codecs),
        "profile.audio.codecs",
        rule.codecs,
        facts.audio.codec,
      ),
    );
  }
  for (const [id, source, actual, numericRule] of scalarRules) {
    if (!numericRule) continue;
    checks.push(check(id, numericStatus(actual, numericRule), source, numericRule, actual));
  }
  return checks;
}

function evaluateSubtitles(
  profile: DeliverySpecProfile,
  facts: DeliveryMediaFacts,
  cues: readonly DeliverySubtitleCue[] | null | undefined,
): DeliverySpecCheck[] {
  const rule = profile.subtitles;
  if (!rule) return [];
  const checks: DeliverySpecCheck[] = [];
  addPresenceCheck(
    checks,
    "subtitles.presence",
    "profile.subtitles.required",
    rule.required,
    facts.subtitles.present,
  );
  if (rule.codecs) {
    const allowedCodecs = rule.codecs;
    const status =
      facts.subtitles.codecs.length === 0
        ? "unchecked"
        : facts.subtitles.codecs.every((codec) => matchesAllowed(codec, allowedCodecs) === "pass")
          ? "pass"
          : "fail";
    checks.push(
      check(
        "subtitles.codec",
        status,
        "profile.subtitles.codecs",
        allowedCodecs,
        facts.subtitles.codecs,
      ),
    );
  }
  if (!rule.validateCues) return checks;
  if (!cues) {
    checks.push(
      check(
        "subtitles.cues",
        "unchecked",
        "profile.subtitles.validateCues",
        { withinDuration: true, nonOverlapping: true },
        null,
        "subtitle_cues_unavailable",
      ),
    );
    return checks;
  }
  const duration = facts.durationSec;
  const ordered = [...cues].sort((left, right) => left.startSec - right.startSec);
  const valid = ordered.every((cue, index) => {
    const previousCue = index === 0 ? null : ordered[index - 1];
    return (
      Number.isFinite(cue.startSec) &&
      Number.isFinite(cue.endSec) &&
      cue.startSec >= 0 &&
      cue.endSec > cue.startSec &&
      (!hasValue(duration) || cue.endSec <= duration) &&
      (previousCue === null || (previousCue !== undefined && cue.startSec >= previousCue.endSec))
    );
  });
  checks.push(
    check(
      "subtitles.cues",
      hasValue(duration) ? (valid ? "pass" : "fail") : "unchecked",
      "profile.subtitles.validateCues",
      { withinDuration: true, nonOverlapping: true },
      cues,
      hasValue(duration) ? undefined : "media_duration_unavailable",
    ),
  );
  return checks;
}

function evaluateAvailableMedia(
  input: EvaluateDeliverySpecInput,
  facts: DeliveryMediaFacts,
): DeliverySpecCheck[] {
  const checks: DeliverySpecCheck[] = [];
  if (input.profile.container) {
    const status =
      facts.container.length === 0
        ? "unchecked"
        : facts.container.some(
              (container) => matchesAllowed(container, input.profile.container ?? []) === "pass",
            )
          ? "pass"
          : "fail";
    checks.push(
      check("container", status, "profile.container", input.profile.container, facts.container),
    );
  }
  if (input.profile.durationSec) {
    checks.push(
      check(
        "duration",
        numericStatus(facts.durationSec, input.profile.durationSec),
        "profile.durationSec",
        input.profile.durationSec,
        facts.durationSec,
      ),
    );
  }
  if (input.profile.bitrateBps) {
    checks.push(
      check(
        "bitrate",
        numericStatus(facts.bitrateBps, input.profile.bitrateBps),
        "profile.bitrateBps",
        input.profile.bitrateBps,
        facts.bitrateBps,
      ),
    );
  }
  return [
    ...checks,
    ...evaluateVideo(input.profile, facts),
    ...evaluateAudio(input.profile, facts),
    ...evaluateSubtitles(input.profile, facts, input.subtitleCues),
  ];
}

/**
 * Purely evaluates ffprobe facts against a named delivery profile. Missing facts,
 * unavailable probes, and unknown probe failures remain unchecked; they can never
 * become a pass merely because another rule is satisfied.
 */
export function evaluateDeliverySpec(input: EvaluateDeliverySpecInput): DeliverySpecEvaluation {
  const { profile, probe } = input;
  const checks =
    probe.status === "available"
      ? evaluateAvailableMedia(input, probe.facts)
      : [
          check(
            "media_probe",
            "unchecked",
            "deliveryMediaProbe",
            { status: "available" },
            { status: probe.status, error: probe.error.code },
            probe.status === "unavailable" ? "media_probe_unavailable" : "media_probe_unknown",
          ),
        ];
  return {
    profileId: profile.id,
    policyVersion: profile.version,
    status: aggregateStatus(checks),
    checks,
  };
}
