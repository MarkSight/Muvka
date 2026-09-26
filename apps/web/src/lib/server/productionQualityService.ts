/**
 * 生成质量检查服务：对已经落盘的候选媒体做确定性探测，产出结构化质量证据。
 *
 * 数据通道：生产任务的 `assessQuality` 端口 → 本模块 → `QualityEvidence[]`，由上层 gate 汇总判定。
 * 事实来源：媒体文件本身（经 `deliveryMediaProbe` 调 ffprobe）以及调用方传入的生成快照和计划；
 * 不读提示词文本，也不调用视觉模型。
 * 单位：本模块对外统一用 ms、Hz、px；探测层给的是秒，进来就换算。
 * 边界：探测服务不可用时返回 `uncertain`，绝不伪造成 pass；只判断事实，不改媒体、不写库。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 表写入的调用形态。
 */
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import {
  type CreativePlan,
  type GenerationSnapshot,
  type ProductionResult,
  type QualityCheckKind,
  type QualityEvidence,
  productionError,
  productionOk,
} from "@markartland/shared";
import type { DeliveryMediaFacts, DeliveryMediaProbeResult } from "./deliveryMediaProbe";
import { clearDeliveryMediaProbeCache, probeDeliveryMedia } from "./deliveryMediaProbe";

export { clearDeliveryMediaProbeCache };

// ── 类型 ─────────────────────────────────────────────────────────────────────

/**
 * 技术探测结果的扁平投影。字段缺省一律表示「没探到」，调用方必须当作不确定证据，不能当通过。
 */
export interface TechnicalProbeResult {
  /** 文件在磁盘上存在；false 时其他字段都没有意义。 */
  exists: boolean;
  /** 容器时长，单位 ms；没探到为 undefined。 */
  durationMs?: number;
  hasAudioTrack?: boolean;
  /** 音频采样率，单位 Hz；无音轨或没探到为 null。 */
  audioSampleRateHz?: number | null;
  /** 音频声道数；无音轨或没探到为 null。 */
  audioChannels?: number | null;
  /** 音频流时长，单位 ms，按流探测（原生音画同容器）。
   *  容器同时装视频和音频时，音频可能短于容器时长（例如 10 秒视频里只有 5 秒音频）。
   *  拿不到按流数据时为 undefined，此时调用方回落到容器时长。 */
  audioDurationMs?: number;
  /** 视频分辨率，单位 px。 */
  resolution?: { width: number; height: number };
  /** 探测到的容器格式（如 `mov,mp4,m4a` 取第一项）；没探到为 undefined。 */
  format?: string;
}

/** 从生成媒体里探到的音轨信息。 */
export interface AudioTrackInfo {
  /** 音频时长，单位 ms。 */
  durationMs: number;
  /** 采样率，单位 Hz；没探到为 null。 */
  sampleRate: number | null;
  /** 声道数；没探到为 null。 */
  channels: number | null;
}

/**
 * 面向调用方的候选媒体轻量视图；E 层把 `GeneratedMedia` 形状直接喂给 `assessQuality` 端口，
 * 所以字段是后者的子集。
 */
export interface GenerationCandidate {
  candidateId: string;
  mediaType: "video" | "image" | "audio";
  contentHash: string;
  location: { kind: "local_path" | "remote_url"; value: string };
  /** 候选时长，单位 ms；没记录为 null。 */
  durationMs?: number | null;
  /** 宽度，单位 px；没记录为 null。 */
  widthPx?: number | null;
  /** 高度，单位 px；没记录为 null。 */
  heightPx?: number | null;
  hasAudio?: boolean;
  /** true 表示生成媒体自带原生音轨（与视频同文件，例如 H3 音画同 VAE 解码）。
   *  为 true 时不需要单独的音轨文件或 TTS 兜底。 */
  nativeAudio?: boolean;
  /** 探测到的音轨详情；`nativeAudio` 为 true 或探测确认有音频时填充。 */
  audioTrackInfo?: AudioTrackInfo | null;
}

// ── 内部助手 ─────────────────────────────────────────────────────────────────

/** 各类型媒体允许的扩展名。文件后缀与类型不符按 `invalid_unit` 拒绝，避免拿错类型的探测口径。 */
const SUPPORTED_VIDEO_FORMATS = new Set([".mp4", ".mov", ".webm", ".avi", ".mkv", ".m4v"]);

const SUPPORTED_IMAGE_FORMATS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"]);

const SUPPORTED_AUDIO_FORMATS = new Set([".wav", ".mp3", ".aac", ".ogg", ".flac", ".m4a"]);

/** 按媒体类型取扩展名白名单；`kind` 是闭合联合，三分支已穷尽，因此不需要 default 分支。 */
function formatSet(kind: "video" | "image" | "audio"): Set<string> {
  switch (kind) {
    case "video":
      return SUPPORTED_VIDEO_FORMATS;
    case "image":
      return SUPPORTED_IMAGE_FORMATS;
    case "audio":
      return SUPPORTED_AUDIO_FORMATS;
  }
}

/**
 * 把探测层的秒制结果换成 ms 制投影。探测不可用时返回 `{ exists: false }`——这不等于文件不存在，
 * 调用方以 `exists` 为首要判据；`mediaPath` 形参当前没有被使用。
 */
function probeResultToTechnical(
  mediaPath: string,
  kind: "video" | "image" | "audio",
  probe: DeliveryMediaProbeResult,
): TechnicalProbeResult {
  if (probe.status !== "available") {
    return { exists: false };
  }

  const facts: DeliveryMediaFacts = probe.facts;
  // 容器时长是浮点秒，四舍五入到 ms；探不到为 undefined。
  const durationMs = facts.durationSec !== null ? Math.round(facts.durationSec * 1000) : undefined;

  const result: TechnicalProbeResult = {
    exists: true,
    durationMs,
    format: facts.container.length > 0 ? facts.container[0] : undefined,
  };

  if (kind === "video" || kind === "image") {
    if (facts.video.resolution) {
      result.resolution = {
        width: facts.video.resolution.width,
        height: facts.video.resolution.height,
      };
    }
  }

  if (kind === "video") {
    result.hasAudioTrack = facts.audio.present;
    result.audioSampleRateHz = facts.audio.sampleRateHz;
    result.audioChannels = facts.audio.channels;
    if (facts.audio.present) {
      const audioStream = facts.streams.find((stream) => stream.kind === "audio");
      if (audioStream?.durationSec != null) {
        result.audioDurationMs = Math.round(audioStream.durationSec * 1000);
      }
    }
  }

  if (kind === "audio") {
    result.hasAudioTrack = true;
    result.audioSampleRateHz = facts.audio.sampleRateHz;
    result.audioChannels = facts.audio.channels;
    result.audioDurationMs = durationMs;
  }

  return result;
}

/** 当前时间戳（ms）；证据的 `capturedAtMs` 与 id 都用它。 */
function nowMs(): number {
  return Date.now();
}

/**
 * 生成证据 id，形如 `ev_<毫秒时间戳>_<8 位随机>`。只在一次评估内唯一，不保证跨进程不重复；
 * 随机后缀是为了同一毫秒内产生的多条证据不撞 id。
 */
function makeEvidenceId(): string {
  return `ev_${nowMs()}_${Math.random().toString(36).slice(2, 10)}`;
}

// ── 对外 API ─────────────────────────────────────────────────────────────────

/**
 * 探测媒体文件的基础技术属性，供质量检查与音画检查共用。
 * 路径为空按 `invalid_input` 拒绝；http(s) 地址按 `reference_unavailable` 拒绝并要求先落盘
 * （探测只认本地文件）。文件不存在或不是普通文件时返回 `exists: false` 而不是错误——「没有文件」
 * 是检查结论的一部分。后缀与 `kind` 不符按 `invalid_unit` 拒绝。ffprobe 不可用或读不出容器时
 * 仍返回成功，只保证 `exists: true`，其余字段缺省，调用方按不确定证据处理。
 */
export async function evaluateMediaTechnicalProbe(
  mediaPath: string,
  kind: "video" | "image" | "audio",
): Promise<ProductionResult<TechnicalProbeResult>> {
  if (!mediaPath || typeof mediaPath !== "string" || !mediaPath.trim()) {
    return productionError("invalid_input", "media_path_required", { recoverable: false });
  }

  const trimmedPath = mediaPath.trim();
  if (/^https?:\/\//i.test(trimmedPath)) {
    return productionError(
      "reference_unavailable",
      "remote media must be persisted before technical probing",
      { recoverable: true },
    );
  }

  // 先 stat 确认存在：文件被删是常见情况，返回结论而不是错误。
  try {
    const stats = await stat(trimmedPath);
    if (!stats.isFile()) {
      return productionOk({ exists: false });
    }
  } catch {
    return productionOk({ exists: false });
  }

  // 后缀必须与期望类型一致，否则 ffprobe 的字段含义不可比。
  const ext = extname(trimmedPath).toLowerCase();
  const allowed = formatSet(kind);
  if (!allowed.has(ext)) {
    return productionError("invalid_unit", `extension ${ext} not supported for ${kind}`, {
      recoverable: true,
      details: { expectedFormats: [...allowed], actual: ext },
    });
  }

  // 交给 ffprobe 探测；探测层的缓存与超时语义由 deliveryMediaProbe 决定。
  const probe = await probeDeliveryMedia({ mediaPath: trimmedPath });

  if (probe.status !== "available") {
    // 文件确认存在（上面 stat 过），但技术事实读不出来：ffprobe 缺失、容器损坏或超时。
    // 只保证存在性，其余字段留空，调用方按不确定证据处理，不能当成通过。
    return productionOk({ exists: true });
  }

  return productionOk(probeResultToTechnical(trimmedPath, kind, probe));
}

/**
 * 检查视频候选里原生音轨的质量，比 `assessMediaQuality` 里的 hasAudio 布尔判断更细。
 * 三条判据：音轨存在、音频时长不小于视频时长的 80%、采样率不低于 22050 Hz（44.1 kHz 的一半）。
 * 非视频候选直接返回空数组——图片和音频候选不走这条检查。
 * 探测失败返回 `uncertain` 而不是失败：拿不到事实时不下结论。
 */
export async function assessAudioTrackQuality(
  candidate: GenerationCandidate,
  snapshot: GenerationSnapshot,
  plan: CreativePlan,
): Promise<ProductionResult<QualityEvidence[]>> {
  if (!candidate || !snapshot || !plan) {
    return productionError("invalid_input", "candidate_snapshot_and_plan_required", {
      recoverable: false,
    });
  }

  const mediaPath = candidate.location.value;
  const evidences: QualityEvidence[] = [];
  const capturedAtMs = nowMs();

  // 只有视频候选可能带原生音轨。
  if (candidate.mediaType !== "video") {
    return productionOk([]);
  }

  // 复用技术探测拿音频字段；探测失败降级为一条 uncertain 证据。
  const probeResult = await evaluateMediaTechnicalProbe(mediaPath, "video");
  if (!probeResult.ok) {
    return productionOk([
      {
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
        kind: "audio",
        timeRanges: [],
        verdict: "uncertain",
        reason: "audio_probe_unavailable",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      },
    ]);
  }

  const tech = probeResult.value;

  // 判据 1：音轨必须存在；缺音轨直接定为 fail 并返回，不再看后面两条。
  if (!tech.hasAudioTrack) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "fail",
      reason: "audio_track_missing",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
    return productionOk(evidences);
  }

  // 判据 2：音频时长至少要有视频时长的 80%。优先用按流探测到的音频时长（原生音画同容器），
  // 拿不到才回落到容器时长与候选字段，保证旧数据行为不变。
  const videoDurationMs = tech.durationMs ?? candidate.durationMs ?? 0;
  const audioDurationMs = tech.audioDurationMs ?? tech.durationMs ?? candidate.durationMs ?? 0;
  if (videoDurationMs > 0 && audioDurationMs < videoDurationMs * 0.8) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "fail",
      reason: `audio_duration_mismatch: audio=${audioDurationMs}ms, video=${videoDurationMs}ms`,
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
  }

  // 判据 3：采样率不低于 22050 Hz（44.1 kHz 的一半，低于此判为不达标）。
  if (tech.audioSampleRateHz !== undefined && tech.audioSampleRateHz !== null) {
    if (tech.audioSampleRateHz < 22050) {
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
        kind: "audio",
        timeRanges: [],
        verdict: "fail",
        reason: `sample_rate_too_low: ${tech.audioSampleRateHz}Hz, minimum_22050Hz`,
        referenceHashes: [candidate.contentHash],
        confidence: "high",
        capturedAtMs,
      });
    }
  } else {
    // 采样率没探到：给 uncertain，不算失败，也不能算通过。
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "uncertain",
      reason: "sample_rate_not_probed",
      referenceHashes: [candidate.contentHash],
      confidence: null,
      capturedAtMs,
    });
  }

  // 前面没产出 fail/uncertain 才补一条 pass，避免同一 checker 同时给通过和失败。
  if (!evidences.some((e) => e.verdict === "fail" || e.verdict === "uncertain")) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
      kind: "audio",
      timeRanges: [],
      verdict: "pass",
      reason: "audio_track_quality_acceptable",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
  }

  return productionOk(evidences);
}

/**
 * 对照生成快照对候选媒体做一轮确定性检查，返回多条证据（技术探测、格式、时长、音轨、分辨率）。
 *
 * 检查口径来自快照的 `parameters`（目标时长、分辨率、是否要音频），`plan` 只用于填 `planRef`，
 * 不参与判定。每条判据各自产出一条证据，空数组表示没有可判的项。
 * 探测服务不可用时返回 `uncertain`，绝不伪造 pass。
 */
export async function assessMediaQuality(
  snapshot: GenerationSnapshot,
  candidate: GenerationCandidate,
  plan: CreativePlan,
): Promise<ProductionResult<QualityEvidence[]>> {
  if (!snapshot || !candidate || !plan) {
    return productionError("invalid_input", "snapshot_candidate_and_plan_required", {
      recoverable: false,
    });
  }

  const mediaPath = candidate.location.value;
  const kind = candidate.mediaType;
  const evidences: QualityEvidence[] = [];
  const capturedAtMs = nowMs();

  // ── 1. 技术探测 ──
  const probeResult = await evaluateMediaTechnicalProbe(mediaPath, kind);
  if (!probeResult.ok) {
    // 探测本身出错（不是「文件不存在」）时只给 uncertain，后面几项判据没有事实基础，不继续。
    return productionOk([
      {
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "technical_probe", checkerVersion: 1 },
        kind: "technical" as QualityCheckKind,
        timeRanges: [],
        verdict: "uncertain",
        reason: `technical_probe_unavailable: ${probeResult.message}`,
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      },
    ]);
  }

  const tech = probeResult.value;

  // 文件不存在是硬失败，直接返回，不再做后面的判据。
  if (!tech.exists) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "technical_probe", checkerVersion: 1 },
      kind: "technical",
      timeRanges: [],
      verdict: "fail",
      reason: "media_file_not_found_or_unreadable",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });

    return productionOk(evidences);
  }

  // 格式比对用容器名而不是文件后缀：后缀在探测前已按类型白名单校验过。
  // 探到格式但不在白名单里判 fail；完全没探到格式判 uncertain（expectedFormat 只用于失败文案）。
  const expectedFormat = kind === "video" ? "mp4" : kind === "image" ? "png" : "aac";
  const actualFormat = tech.format?.toLowerCase();
  const formatMatches = actualFormat
    ? kind === "video"
      ? ["mp4", "mov", "m4v", "matroska", "webm"].includes(actualFormat)
      : kind === "image"
        ? ["png", "jpeg", "jpg", "webp", "gif", "bmp"].includes(actualFormat)
        : ["aac", "wav", "mp3", "ogg", "flac", "m4a"].includes(actualFormat)
    : false;
  if (!formatMatches) {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "format_check", checkerVersion: 1 },
      kind: "technical",
      timeRanges: [],
      verdict: actualFormat ? "fail" : "uncertain",
      reason: actualFormat
        ? `unexpected_format: expected=${expectedFormat}, actual=${actualFormat}`
        : "format_not_probed",
      referenceHashes: [candidate.contentHash],
      confidence: actualFormat ? "high" : null,
      capturedAtMs,
    });
  } else {
    evidences.push({
      evidenceId: makeEvidenceId(),
      candidateId: candidate.candidateId,
      candidateHash: candidate.contentHash,
      planRef: { planId: plan.planId, planVersion: plan.revision },
      policy: { policyId: "quality_service_v1", policyVersion: 1 },
      checker: { checkerId: "format_check", checkerVersion: 1 },
      kind: "technical",
      timeRanges: [],
      verdict: "pass",
      reason: "format_match",
      referenceHashes: [candidate.contentHash],
      confidence: "high",
      capturedAtMs,
    });
  }

  // ── 2. 时长检查 ──
  if (kind === "video" || kind === "audio") {
    // 实际时长与快照目标时长比；快照没给目标时长（<= 0）时不判。
    const targetMs = snapshot.parameters.targetDurationMs;
    if (tech.durationMs !== undefined && targetMs > 0) {
      const ratio = tech.durationMs / targetMs;
      // 不足目标时长一半判 fail，达到一半就算可接受。
      if (ratio < 0.5) {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "duration_check", checkerVersion: 1 },
          kind: "technical",
          timeRanges: [],
          verdict: "fail",
          reason: `duration_too_short: actual=${tech.durationMs}ms, target=${targetMs}ms`,
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      } else {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "duration_check", checkerVersion: 1 },
          kind: "technical",
          timeRanges: [],
          verdict: "pass",
          reason: `duration_acceptable: actual=${tech.durationMs}ms, target=${targetMs}ms`,
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      }
    } else {
      // 两种不确定：时长没探到，或快照没给目标时长（<= 0）。
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "duration_check", checkerVersion: 1 },
        kind: "technical",
        timeRanges: [],
        verdict: "uncertain",
        reason: tech.durationMs === undefined ? "duration_not_probed" : "target_duration_zero",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      });
    }
  }

  // ── 3. 音轨检查（仅视频） ──
  // 分支顺序：没探到音轨信息 → uncertain；快照要求音频但没有音轨 → fail；
  // 有音轨且候选声明是原生音轨 → 查采样率与音频时长；其余（有音轨未声明原生，或本就不要求音频）→ pass。
  if (kind === "video") {
    if (tech.hasAudioTrack !== undefined) {
      if (snapshot.parameters.generateAudio && !tech.hasAudioTrack) {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
          kind: "audio",
          timeRanges: [],
          verdict: "fail",
          reason: "expected_audio_track_missing",
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      } else if (tech.hasAudioTrack && candidate.nativeAudio) {
        // 原生音轨的加强检查：采样率与音频时长都要达标。
        // 音频时长优先按流探测，拿不到才回落容器/候选时长；视频时长反过来优先候选字段。
        const audioDurationMs =
          tech.audioDurationMs ?? tech.durationMs ?? candidate.durationMs ?? 0;
        const videoDurationMs = candidate.durationMs ?? tech.durationMs ?? 0;

        // 采样率判据同 `assessAudioTrackQuality`：低于 22050 Hz 判 fail，没探到判 uncertain。
        if (tech.audioSampleRateHz !== undefined && tech.audioSampleRateHz !== null) {
          if (tech.audioSampleRateHz < 22050) {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
              kind: "audio",
              timeRanges: [],
              verdict: "fail",
              reason: `native_audio_sample_rate_too_low: ${tech.audioSampleRateHz}Hz, minimum_22050Hz`,
              referenceHashes: [candidate.contentHash],
              confidence: "high",
              capturedAtMs,
            });
          } else {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
              kind: "audio",
              timeRanges: [],
              verdict: "pass",
              reason: `native_audio_sample_rate_ok: ${tech.audioSampleRateHz}Hz`,
              referenceHashes: [candidate.contentHash],
              confidence: "high",
              capturedAtMs,
            });
          }
        } else {
          evidences.push({
            evidenceId: makeEvidenceId(),
            candidateId: candidate.candidateId,
            candidateHash: candidate.contentHash,
            planRef: { planId: plan.planId, planVersion: plan.revision },
            policy: { policyId: "quality_service_v1", policyVersion: 1 },
            checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
            kind: "audio",
            timeRanges: [],
            verdict: "uncertain",
            reason: "native_audio_sample_rate_not_probed",
            referenceHashes: [candidate.contentHash],
            confidence: null,
            capturedAtMs,
          });
        }

        // 音频时长至少视频时长的 80%，与 `assessAudioTrackQuality` 同一口径。
        if (videoDurationMs > 0 && audioDurationMs < videoDurationMs * 0.8) {
          evidences.push({
            evidenceId: makeEvidenceId(),
            candidateId: candidate.candidateId,
            candidateHash: candidate.contentHash,
            planRef: { planId: plan.planId, planVersion: plan.revision },
            policy: { policyId: "quality_service_v1", policyVersion: 1 },
            checker: { checkerId: "audio_track_quality", checkerVersion: 1 },
            kind: "audio",
            timeRanges: [],
            verdict: "fail",
            reason: `native_audio_duration_mismatch: audio=${audioDurationMs}ms, video=${videoDurationMs}ms`,
            referenceHashes: [candidate.contentHash],
            confidence: "high",
            capturedAtMs,
          });
        }

        // 汇总判定：只有上面两条 audio_track_quality 都没 fail 才补一条 pass，避免同一检查既过又不过。
        const hasFailure = evidences.some(
          (e) => e.checker.checkerId === "audio_track_quality" && e.verdict === "fail",
        );
        if (!hasFailure) {
          evidences.push({
            evidenceId: makeEvidenceId(),
            candidateId: candidate.candidateId,
            candidateHash: candidate.contentHash,
            planRef: { planId: plan.planId, planVersion: plan.revision },
            policy: { policyId: "quality_service_v1", policyVersion: 1 },
            checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
            kind: "audio",
            timeRanges: [],
            verdict: "pass",
            reason: "native_audio_track_present_and_valid",
            referenceHashes: [candidate.contentHash],
            confidence: "high",
            capturedAtMs,
          });
        }
      } else {
        evidences.push({
          evidenceId: makeEvidenceId(),
          candidateId: candidate.candidateId,
          candidateHash: candidate.contentHash,
          planRef: { planId: plan.planId, planVersion: plan.revision },
          policy: { policyId: "quality_service_v1", policyVersion: 1 },
          checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
          kind: "audio",
          timeRanges: [],
          // 有音轨但没声明原生（或本就不要求音频）：按已有事实给 pass。
          verdict: "pass",
          reason: tech.hasAudioTrack ? "audio_track_present" : "audio_not_required",
          referenceHashes: [candidate.contentHash],
          confidence: "high",
          capturedAtMs,
        });
      }
    } else {
      // 探测结果里没有音轨字段：无法判断，给 uncertain。
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "audio_presence_check", checkerVersion: 1 },
        kind: "audio",
        timeRanges: [],
        verdict: "uncertain",
        reason: "audio_probe_unavailable",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      });
    }
  }

  // ── 4. 分辨率检查（视频/图片） ──
  // 目标分辨率写成 `<宽>x<高>`；解析不出数字就整条跳过，不产出证据。
  if (kind === "video" || kind === "image") {
    if (tech.resolution) {
      const targetRes = snapshot.parameters.resolution;
      if (targetRes) {
        const [targetW, targetH] = targetRes.split("x").map(Number);
        if (targetW && targetH) {
          const widthRatio = tech.resolution.width / targetW;
          const heightRatio = tech.resolution.height / targetH;
          // 允许约 ±20% 浮动：任一边小于目标的 80% 或大于 125% 都判不匹配。
          if (widthRatio < 0.8 || heightRatio < 0.8 || widthRatio > 1.25 || heightRatio > 1.25) {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "resolution_check", checkerVersion: 1 },
              kind: "technical",
              timeRanges: [],
              verdict: "fail",
              reason: `resolution_mismatch: expected=${targetRes}, actual=${tech.resolution.width}x${tech.resolution.height}`,
              referenceHashes: [candidate.contentHash],
              confidence: "high",
              capturedAtMs,
            });
          } else {
            evidences.push({
              evidenceId: makeEvidenceId(),
              candidateId: candidate.candidateId,
              candidateHash: candidate.contentHash,
              planRef: { planId: plan.planId, planVersion: plan.revision },
              policy: { policyId: "quality_service_v1", policyVersion: 1 },
              checker: { checkerId: "resolution_check", checkerVersion: 1 },
              kind: "technical",
              timeRanges: [],
              verdict: "pass",
              reason: `resolution_acceptable: ${tech.resolution.width}x${tech.resolution.height}`,
              referenceHashes: [candidate.contentHash],
              confidence: "high",
              capturedAtMs,
            });
          }
        }
      }
    } else {
      // 探测没拿到分辨率：uncertain，不能按不匹配处理。
      evidences.push({
        evidenceId: makeEvidenceId(),
        candidateId: candidate.candidateId,
        candidateHash: candidate.contentHash,
        planRef: { planId: plan.planId, planVersion: plan.revision },
        policy: { policyId: "quality_service_v1", policyVersion: 1 },
        checker: { checkerId: "resolution_check", checkerVersion: 1 },
        kind: "technical",
        timeRanges: [],
        verdict: "uncertain",
        reason: "resolution_not_probed",
        referenceHashes: [candidate.contentHash],
        confidence: null,
        capturedAtMs,
      });
    }
  }

  return productionOk(evidences);
}
