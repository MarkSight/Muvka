/**
 * 音色 profile 的运行期辅助（D-403 / D-404 / D-409）：试听脚本、锚点质检、待选锚点候选与确认定锚。
 *
 * 数据通道：设计 / 上传 worker 合成或预处理出锚点音频 → {@link measureAnchorQa} 质检 →
 * {@link recordAnchorCandidate} 以 `target_kind = voice_profile` 的音频候选暂存（profile 仍是草稿）→
 * 用户选定后 {@link confirmVoiceProfileAnchor} 落成媒体版本并让 profile 就绪。
 * 为什么暂存在候选里：`voice_profiles` 的锚点列只在「就绪」时才会被写入（命令口的唯一路径），
 * 草稿阶段的试听字节和质检结果不新增表，沿用候选的 `prompt`（转写）与 `inputFingerprint`（质检）。
 * 边界：确认定锚走 `voiceProfileCommands` 与 `materializeMediaVersion`，本文件不直接写这两张表。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type MarkArtLandDb,
  assets,
  materializeForProvider,
  mediaAssetVersions,
  mediaCandidates,
  projects,
} from "@markartland/db";
import { type VoiceProfileQa, VoiceProfileQaSchema } from "@markartland/shared";
import { and, desc, eq, inArray, like } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./dataObjects/contracts";
import { materializeMediaVersion } from "./dataObjects/mediaVersionCommands";
import {
  getVoiceProfile,
  listVoiceProfiles,
  markVoiceProfileReady,
} from "./dataObjects/voiceProfileCommands";
import { runFfmpeg } from "./ffmpeg";
import { recordMediaCandidate } from "./mediaCandidates";
import { resolveOwnerIdForProject } from "./providerConfigResolution";

/**
 * 固定试听脚本（D-404 第 3 步）：覆盖平翘舌、前后鼻音、轻声、问句与长句，约 80 字。
 * 锚点合成时它就是 `ref_text`，所以必须与音频逐字一致；改动它会让已存锚点的转写失配，属于破坏性变更。
 */
export const VOICE_AUDITION_SCRIPT =
  "清晨的风吹过长街，他轻轻推开那扇旧木门，问道：你还记得我们说过的话吗？山高水长，人心难测，可我依然愿意相信，只要彼此坦诚，再远的路也走得到头。";

/** 锚点时长范围（毫秒）：下限防止参考信息不足，上限防止超出克隆模型的参考长度；数值为设计自评。 */
export const ANCHOR_MIN_MS = 5_000;
export const ANCHOR_MAX_MS = 30_000;
/** 真峰值上限（dBTP）：高于它视为削波。 */
const ANCHOR_MAX_TRUE_PEAK_DB = -1;
/** 起始静音上限（毫秒）：参考音频开头静音过长会被克隆进每一句。 */
const ANCHOR_MAX_LEADING_SILENCE_MS = 1_500;

/** 一次 ffmpeg 同时跑静音检测与 EBU R128，参数顺序固定，输出落在 stderr。 */
export function buildAnchorQaFfmpegArgs(absolutePath: string): string[] {
  return [
    "-hide_banner",
    "-nostats",
    "-i",
    absolutePath,
    "-af",
    "silencedetect=noise=-45dB:d=0.05,ebur128=peak=true",
    "-f",
    "null",
    "-",
  ];
}

function lastNumber(text: string, pattern: RegExp): number | null {
  const matches = [...text.matchAll(pattern)];
  const last = matches[matches.length - 1]?.[1];
  return last === undefined ? null : Number(last);
}

/** 从 ffmpeg 输出解析锚点质检结果；任何关键字段缺失返回 null（不编造数字）。 */
export function parseAnchorQa(stderr: string): VoiceProfileQa | null {
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const sampleRate = /(\d+)\s*Hz/.exec(stderr);
  const integratedLufs = lastNumber(stderr, /\bI:\s+(-?\d+(?:\.\d+)?)\s+LUFS/g);
  const truePeakDb = lastNumber(stderr, /Peak:\s+(-?\d+(?:\.\d+)?)\s+dBFS/g);
  if (!duration || !sampleRate || integratedLufs === null || truePeakDb === null) return null;
  const durationMs = Math.round(
    (Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000,
  );
  const starts = [...stderr.matchAll(/silence_start:\s*(-?\d+(?:\.\d+)?)/g)].map((m) =>
    Number(m[1]),
  );
  const ends = [...stderr.matchAll(/silence_end:\s*(-?\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const leadingSilenceMs =
    starts[0] !== undefined && starts[0] <= 0.01 && ends[0] !== undefined
      ? Math.round(ends[0] * 1000)
      : 0;
  return VoiceProfileQaSchema.parse({
    durationMs,
    sampleRateHz: Number(sampleRate[1]),
    integratedLufs,
    truePeakDb,
    leadingSilenceMs,
  });
}

/** 实测一段音频的锚点质检；测不出来（ffmpeg 不可用 / 输出不可解析）抛 `voice_anchor_unmeasurable`。 */
export async function measureAnchorQa(
  absolutePath: string,
  run: (args: string[], options: object) => Promise<unknown> = runFfmpeg,
): Promise<VoiceProfileQa> {
  let result: unknown;
  try {
    result = await run(buildAnchorQaFfmpegArgs(absolutePath), {});
  } catch (error) {
    // ffmpeg 把 `-f null` 的统计信息写在 stderr；非零退出码时 execFile 的错误对象也带着 stderr。
    result = error;
  }
  const stderr = (result as { stderr?: unknown } | null)?.stderr;
  const qa = typeof stderr === "string" ? parseAnchorQa(stderr) : null;
  if (!qa) throw new Error("voice_anchor_unmeasurable: could not read the audio levels");
  return qa;
}

/** 锚点质检判定；合格返回 null，否则返回稳定码。不自动截断或修复。 */
export function anchorQaViolation(qa: VoiceProfileQa): string | null {
  if (qa.durationMs < ANCHOR_MIN_MS) return "voice_sample_too_short";
  if (qa.durationMs > ANCHOR_MAX_MS) return "voice_sample_too_long";
  if (qa.truePeakDb > ANCHOR_MAX_TRUE_PEAK_DB) return "voice_anchor_clipped";
  if (qa.leadingSilenceMs > ANCHOR_MAX_LEADING_SILENCE_MS) return "voice_anchor_leading_silence";
  return null;
}

/** 待选候选的指纹前缀：锚点（用户选定后成为 profile 的锚点）与试听（仅供试听，不能成为锚点）。 */
const ANCHOR_PREFIX = "voice-anchor:";
const AUDITION_PREFIX = "voice-audition:";

export interface AnchorCandidateInput {
  projectId: string;
  profileId: string;
  /** 锚点音频文件（data ref）；失败候选可为 null。 */
  filePath: string | null;
  /** 锚点逐字转写（`ref_text`）；写进候选的 `prompt`。 */
  transcript: string;
  language: string;
  qa: VoiceProfileQa | null;
  model: string;
  kind?: "anchor" | "audition";
  /** 候选没能产出时的失败原因（稳定码开头）。 */
  errorReason?: string;
}

/** 登记一条待选锚点 / 试听候选（不选中、不改 profile）。 */
export function recordAnchorCandidate(db: MarkArtLandDb, input: AnchorCandidateInput) {
  const prefix = input.kind === "audition" ? AUDITION_PREFIX : ANCHOR_PREFIX;
  return recordMediaCandidate(db, {
    projectId: input.projectId,
    targetKind: "voice_profile",
    targetId: input.profileId,
    mediaKind: "audio",
    filePath: input.filePath,
    state: input.errorReason ? "failed" : "succeeded",
    ...(input.errorReason ? { errorReason: input.errorReason } : {}),
    prompt: input.transcript,
    model: input.model,
    inputFingerprint: `${prefix}${JSON.stringify({ language: input.language, qa: input.qa })}`,
  });
}

/**
 * 确认定锚：把 profile 最近一条成功的待选锚点落成媒体版本并让 profile 就绪。
 *
 * 失败带稳定码（在 message 开头）：没有待选锚点 `voice_anchor_missing`；质检不合格给对应码；
 * 已停用的 profile 由命令口拒绝。先落盘后登记：候选字节本就在存储里，这里只登记版本。
 */
export function confirmVoiceProfileAnchor(
  db: MarkArtLandDb,
  context: OperationContext,
  profileId: string,
) {
  const profile = getVoiceProfile(db, context, profileId);
  if (!profile.ok) return profile;
  if (profile.value.state === "retired") {
    return domainFailure("invalid_transition", "A retired voice profile cannot be anchored");
  }
  const projectId = context.projectId ?? "";
  const candidate = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "voice_profile"),
        eq(mediaCandidates.targetId, profileId),
        eq(mediaCandidates.mediaKind, "audio"),
        eq(mediaCandidates.state, "succeeded"),
        like(mediaCandidates.inputFingerprint, `${ANCHOR_PREFIX}%`),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt), desc(mediaCandidates.id))
    .get();
  if (!candidate?.filePath || !candidate.prompt) {
    return domainFailure("not_found", "voice_anchor_missing: no anchor candidate to confirm");
  }
  const meta = JSON.parse((candidate.inputFingerprint ?? "").slice(ANCHOR_PREFIX.length)) as {
    language: string;
    qa: VoiceProfileQa | null;
  };
  if (meta.qa) {
    const violation = anchorQaViolation(meta.qa);
    if (violation) return domainFailure("invalid_input", `${violation}: anchor failed its checks`);
  }
  const ownerUserId = resolveOwnerIdForProject(db, projectId);
  if (!ownerUserId) return domainFailure("not_found", "Project owner not found");
  const bytes = readFileSync(materializeForProvider(candidate.filePath));
  const version = materializeMediaVersion(db, {
    ownerUserId,
    dataRef: candidate.filePath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteLength: bytes.byteLength,
    mediaKind: "audio",
    mediaType: "audio/wav",
    ...(meta.qa ? { durationMs: meta.qa.durationMs, audioSampleRateHz: meta.qa.sampleRateHz } : {}),
  });
  const ready = markVoiceProfileReady(db, context, profileId, {
    anchorMediaVersionId: version.id,
    anchorTranscript: candidate.prompt,
    language: meta.language,
    ...(meta.qa ? { qa: meta.qa } : {}),
  });
  return ready.ok ? domainSuccess(ready.value, []) : ready;
}

/** 解析待选候选的指纹：区分锚点 / 试听并取回语言与质检；不是音色候选（或指纹损坏）返回 null。 */
function parseAnchorCandidate(inputFingerprint: string | null) {
  for (const [prefix, kind] of [
    [ANCHOR_PREFIX, "anchor"],
    [AUDITION_PREFIX, "audition"],
  ] as const) {
    if (!inputFingerprint?.startsWith(prefix)) continue;
    try {
      const meta = JSON.parse(inputFingerprint.slice(prefix.length)) as {
        language: string;
        qa: VoiceProfileQa | null;
      };
      return { kind, language: meta.language, qa: meta.qa };
    } catch {
      return null;
    }
  }
  return null;
}

function draftOwnerAssetId(
  profile: { state: string; name: string },
  characterIdsByName: Map<string, string[]>,
): string | null {
  if (profile.state !== "draft") return null;
  const separator = profile.name.indexOf(" · ");
  if (separator < 0) return null;
  const ids = characterIdsByName.get(profile.name.slice(0, separator));
  return ids?.length === 1 ? (ids[0] ?? null) : null;
}

/**
 * 音色库列表视图（给 UI 用）：每条 profile 带锚点路径、绑定的角色与锁定状态、是否旁白，
 * 草稿 profile 另带待选锚点 / 试听候选（路径走受控媒体路由读取）。只读，所有查询带 `projectId`。
 */
export function listVoiceProfileViews(db: MarkArtLandDb, context: OperationContext) {
  const projectId = context.projectId ?? "";
  const profiles = listVoiceProfiles(db, context);
  const narratorVoiceProfileId =
    db
      .select({ id: projects.narratorVoiceProfileId })
      .from(projects)
      .where(eq(projects.id, projectId))
      .get()?.id ?? null;
  const versionIds = profiles.flatMap((profile) =>
    profile.anchorMediaVersionId ? [profile.anchorMediaVersionId] : [],
  );
  const anchorPathByVersion = new Map(
    (versionIds.length
      ? db
          .select({ id: mediaAssetVersions.id, dataRef: mediaAssetVersions.dataRef })
          .from(mediaAssetVersions)
          .where(inArray(mediaAssetVersions.id, versionIds))
          .all()
      : []
    ).map((row) => [row.id, row.dataRef]),
  );
  const bindings = new Map(
    db
      .select({
        id: assets.id,
        voiceProfileId: assets.voiceProfileId,
        voiceLockedAt: assets.voiceLockedAt,
      })
      .from(assets)
      .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
      .all()
      .flatMap((row) => (row.voiceProfileId ? [[row.voiceProfileId, row] as const] : [])),
  );
  // 草稿音色没有显式的角色外键：worker 以「角色名 · …」命名，这里按名字前缀回溯，重名角色不猜（null）。
  const characterIdsByName = new Map<string, string[]>();
  for (const row of db
    .select({ id: assets.id, name: assets.name })
    .from(assets)
    .where(and(eq(assets.projectId, projectId), eq(assets.type, "character")))
    .all()) {
    characterIdsByName.set(row.name, [...(characterIdsByName.get(row.name) ?? []), row.id]);
  }
  const draftIds = profiles.filter((p) => p.state === "draft").map((p) => p.id);
  const candidates = draftIds.length
    ? db
        .select()
        .from(mediaCandidates)
        .where(
          and(
            eq(mediaCandidates.projectId, projectId),
            eq(mediaCandidates.targetKind, "voice_profile"),
            eq(mediaCandidates.mediaKind, "audio"),
            inArray(mediaCandidates.targetId, draftIds),
          ),
        )
        .orderBy(mediaCandidates.createdAt, mediaCandidates.id)
        .all()
    : [];
  return {
    narratorVoiceProfileId,
    profiles: profiles.map((profile) => {
      const binding = bindings.get(profile.id);
      return {
        ...profile,
        anchorPath: profile.anchorMediaVersionId
          ? (anchorPathByVersion.get(profile.anchorMediaVersionId) ?? null)
          : null,
        boundAssetId: binding?.id ?? null,
        assetId: draftOwnerAssetId(profile, characterIdsByName),
        locked: binding ? binding.voiceLockedAt !== null : false,
        isNarrator: profile.id === narratorVoiceProfileId,
        candidates: candidates
          .filter((candidate) => candidate.targetId === profile.id)
          .flatMap((candidate) => {
            const meta = parseAnchorCandidate(candidate.inputFingerprint);
            if (!meta) return [];
            return [
              {
                id: candidate.id,
                kind: meta.kind,
                filePath: candidate.filePath,
                state: candidate.state,
                errorReason: candidate.errorReason,
                language: meta.language,
                qa: meta.qa,
                createdAt: candidate.createdAt,
              },
            ];
          }),
      };
    }),
  };
}
