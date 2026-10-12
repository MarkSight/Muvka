/**
 * 交付规格校验：拿 ffprobe 事实逐条比对命名档位的规格，产出 pass/fail/unchecked 检查列表。
 *
 * 数据流：`deliveryMediaProbe` 的事实 + 档位 `spec` → 本模块 → `deliveryGateEvaluator` 落库。
 * 纯函数，不读库、不抛错。
 * 不变量：缺事实、探测不可用、探测未知一律 `unchecked`，不会因为别的规则通过就变成 pass；
 * 一组检查里只要有 fail 整体即 fail；有 unchecked 而无 fail 整体即 unchecked。
 * 单位：时长与 cue 时间单位秒；`bitrateBps` 单位 bit/s；`sampleRateHz` 单位 Hz；
 * `video`/`subtitles` 的 `codecs` 与容器名按小写比对。
 * 边界：字幕 cue 由字幕 owner 传入，不从 ffprobe 猜。
 */

import type {
  DeliveryMediaFacts,
  DeliveryMediaProbeResult,
  MediaRatioFacts,
} from "./deliveryMediaProbe";

export const DELIVERY_SPEC_CHECK_STATUSES = ["pass", "fail", "unchecked"] as const;

export type DeliverySpecCheckStatus = (typeof DELIVERY_SPEC_CHECK_STATUSES)[number];

/** 数值区间；`min`/`max` 都可省，同时省略等于不做这项检查。 */
export interface DeliverySpecRange {
  min?: number;
  max?: number;
}

/** 目标值加容差：`|实际值 - value| <= tolerance` 才算通过，容差缺省 0。 */
export interface DeliverySpecTarget {
  value: number;
  tolerance?: number;
}

/** 分辨率区间，宽高各一组；单位 px。 */
export interface DeliverySpecResolution {
  width: DeliverySpecRange;
  height: DeliverySpecRange;
}

/** 比例目标，`value` 是商（如 16/9），`tolerance` 缺省 0。 */
export interface DeliverySpecRatio {
  value: number;
  tolerance?: number;
}

/** 字幕 cue 的时间区间，单位秒；`[startSec, endSec)`。 */
export interface DeliverySubtitleCue {
  startSec: number;
  endSec: number;
}

/** 一份交付规格；字段都可省，省掉即不检查该项。 */
export interface DeliverySpecProfile {
  /** 稳定策略标识，随交付门禁 run 一起落库。 */
  id: string;
  version: string;
  /** 允许的容器名，小写比对，命中任一即通过。 */
  container?: readonly string[];
  /** 容器时长，单位秒；可用区间或带容差的目标值。 */
  durationSec?: DeliverySpecRange | DeliverySpecTarget;
  /** 容器整体码率，单位 bit/s。 */
  bitrateBps?: DeliverySpecRange;
  video?: {
    required?: boolean;
    codecs?: readonly string[];
    pixelFormats?: readonly string[];
    resolution?: DeliverySpecResolution;
    framesPerSecond?: DeliverySpecRange | DeliverySpecTarget;
    /** 允许的旋转角度，单位度；语义与 `deliveryMediaProbe` 归一化后的一致。 */
    rotations?: readonly number[];
    sampleAspectRatio?: DeliverySpecRatio;
    displayAspectRatio?: DeliverySpecRatio;
    bitrateBps?: DeliverySpecRange;
  };
  audio?: {
    required?: boolean;
    /** true 表示音轨必须不存在（轨成片的声音只来自后期三层 stem）；生成 `audio.absent` 检查。 */
    forbidden?: true;
    codecs?: readonly string[];
    channels?: DeliverySpecRange;
    sampleRateHz?: DeliverySpecRange;
    bitrateBps?: DeliverySpecRange;
    /** 集成响度（LUFS），通常上限为负值。 */
    integratedLufs?: DeliverySpecRange;
    /** 真峰值（dBTP）。 */
    truePeak?: DeliverySpecRange;
  };
  subtitles?: {
    required?: boolean;
    codecs?: readonly string[];
    /** true 时校验 cue 的时间顺序与是否超出素材时长。 */
    validateCues?: boolean;
  };
}

/** 单条校验的完整记录，`ruleSource` 指向 profile 里对应的字段路径，便于回溯判据。 */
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
  /** cue 时序由字幕 owner 提供，刻意不从 ffprobe 推断。 */
  subtitleCues?: readonly DeliverySubtitleCue[] | null;
}

/** 数值规则两种形态：区间或带容差的目标值，靠有没有 `value` 字段区分。 */
type NumericRule = DeliverySpecRange | DeliverySpecTarget;

/** 组装一条检查；`detail` 为空串时不写该字段，保持落库记录干净。 */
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

/** 同时排除 null 与 undefined，用于区分「没探到」和「探到 0」。 */
function hasValue<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

/** 比对用的归一化：去空白转小写并丢掉空项，避免大小写与空格造成误判。 */
function normalizeTextValues(values: readonly string[]): string[] {
  return values.map((value) => value.trim().toLowerCase()).filter(Boolean);
}

/** 实际值缺失（null 或空串）记 `unchecked`，有值才比对白名单。 */
function matchesAllowed(value: string | null, allowed: readonly string[]): DeliverySpecCheckStatus {
  if (!value) return "unchecked";
  return normalizeTextValues(allowed).includes(value.trim().toLowerCase()) ? "pass" : "fail";
}

/**
 * 数值规则判定：实际值不是有限数就 `unchecked`；目标值形态比容差，区间形态比上下限。
 * 区间两端都缺失时视为通过——规则本身没提要求。
 */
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

/**
 * 分辨率判定：没探到记 `unchecked`；宽高必须都通过才算 pass，任一项 fail 即 fail。
 * 不把「宽通过、高未探到」折成 pass。
 */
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

/** 比例判定走数值规则，比较的是解析出的商 `value`，不是原始字符串。 */
function ratioStatus(
  value: MediaRatioFacts | null,
  rule: DeliverySpecRatio,
): DeliverySpecCheckStatus {
  if (!value) return "unchecked";
  return numericStatus(value.value, rule);
}

/** 一组检查的整体状态：任一 fail → `fail`；否则任一 unchecked → `unchecked`；全 pass 才 pass。 */
function aggregateStatus(checks: readonly DeliverySpecCheck[]): DeliverySpecCheckStatus {
  if (checks.some((candidate) => candidate.status === "fail")) return "fail";
  if (checks.some((candidate) => candidate.status === "unchecked")) return "unchecked";
  return "pass";
}

/**
 * 存在性检查：`required` 未配置就整条不产生；配置了则要求「必需」与「实际存在」一致，
 * 字幕/音频这种「配了不要求但实际又有」的情况也算不一致，会记 fail。
 */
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

/**
 * 逐项评估视频规格：存在性、编码、像素格式、分辨率、帧率、旋转、两个宽高比、码率。
 * profile 没配的项不产生检查；除存在性外，缺实际值都记 `unchecked`。
 */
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

/**
 * 评估音频规格：存在性、必须不存在（forbidden）、编码，以及声道数、采样率、码率、集成响度、真峰值五个数值项。
 * 后五项按 `scalarRules` 表统一处理，未配置的规则跳过。
 */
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
  if (rule.forbidden) {
    checks.push(
      check(
        "audio.absent",
        facts.audio.present ? "fail" : "pass",
        "profile.audio.forbidden",
        { absent: true },
        { present: facts.audio.present },
      ),
    );
  }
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

/**
 * 评估字幕：存在性、编码白名单（要求每一条字幕流都在白名单里，一条不通过即 fail），
 * 以及 cue 时序。
 *
 * cue 校验先按开始时间排序，再要求每段为正、不超出素材时长、与前一段不重叠。
 * 没有 cue 或素材时长未知都记 `unchecked` 并给 detail，不默认通过。
 */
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

/**
 * 探测可用时按「容器 → 容器时长 → 容器码率 → 视频 → 音频 → 字幕」的顺序生成检查，
 * 顺序不影响结果，只影响审计时读检查列表的便利。
 * 容器白名单是「命中任一即 pass」，与字幕编码的全量白名单不同。
 */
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
 * 拿 ffprobe 事实比对一份命名档位规格的纯函数。
 *
 * 缺事实、探测不可用、探测未知都记 `unchecked`；它们不会因为别的规则通过就变成 pass。
 * 探测不可用时只产出一条 `media_probe` 检查并附上原始错误 code。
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
