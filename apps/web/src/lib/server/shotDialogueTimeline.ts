/**
 * 镜头对白时间轴：每句 TTS 候选在镜头内的起止时刻与音色，写入候选的 `inputFingerprint`，再读回。
 *
 * 为什么放在候选指纹里：台词起止时刻是预混与外挂 `.srt`（D-309）的唯一事实来源，必须和那份音频一起
 * 版本化；`media_candidates` 没有专用列，也不为此加表，指纹本来就是「这条结果由什么输入决定」的稳定串。
 * 边界：只读写 `media_candidates` 的音频候选行（`targetKind = storyboard`），不碰分镜本体。
 */
import { type MarkArtLandDb, mediaCandidates } from "@markartland/db";
import { and, asc, desc, eq, like } from "drizzle-orm";

/** 指纹前缀；同一分镜的整镜预混候选没有这个前缀，靠它与逐句候选区分。 */
export const TTS_LINE_FINGERPRINT_PREFIX = "tts-line:";

export interface ShotDialogueLineFact {
  /** 产出这批台词的任务；同一任务的各句属于同一次合成。 */
  taskId: string;
  lineId: string;
  speaker: string;
  text: string;
  /** 合成用的音色 profile 与锚点：哈希、转写、合成模型任一变化，这句台词音频就过期（D-403）。 */
  voiceProfileId: string;
  anchorSha256: string;
  anchorTranscript: string;
  model: string;
  /** 在镜头内的起止时刻，毫秒。 */
  startMs: number;
  endMs: number;
}

/** 逐句候选的指纹：前缀 + JSON，字段顺序固定，相同输入得到相同串。 */
export function encodeTtsLineFingerprint(fact: ShotDialogueLineFact): string {
  return `${TTS_LINE_FINGERPRINT_PREFIX}${JSON.stringify({
    taskId: fact.taskId,
    lineId: fact.lineId,
    speaker: fact.speaker,
    text: fact.text,
    voiceProfileId: fact.voiceProfileId,
    anchorSha256: fact.anchorSha256,
    anchorTranscript: fact.anchorTranscript,
    model: fact.model,
    startMs: fact.startMs,
    endMs: fact.endMs,
  })}`;
}

function decodeTtsLineFingerprint(fingerprint: string): ShotDialogueLineFact | null {
  if (!fingerprint.startsWith(TTS_LINE_FINGERPRINT_PREFIX)) return null;
  try {
    const raw = JSON.parse(fingerprint.slice(TTS_LINE_FINGERPRINT_PREFIX.length)) as Record<
      string,
      unknown
    >;
    if (
      typeof raw.taskId !== "string" ||
      typeof raw.lineId !== "string" ||
      typeof raw.speaker !== "string" ||
      typeof raw.text !== "string" ||
      typeof raw.voiceProfileId !== "string" ||
      typeof raw.anchorSha256 !== "string" ||
      typeof raw.anchorTranscript !== "string" ||
      typeof raw.model !== "string" ||
      typeof raw.startMs !== "number" ||
      typeof raw.endMs !== "number"
    ) {
      return null;
    }
    return raw as unknown as ShotDialogueLineFact;
  } catch {
    return null;
  }
}

/**
 * 读回一个分镜最近一次 TTS 的逐句时间轴（按起点排序）。
 * 只取最近一次任务的各句；指纹不合格的行忽略。没有逐句候选返回空数组。
 */
export function loadShotDialogueLines(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
  storyboardId: string,
): ShotDialogueLineFact[] {
  const rows = db
    .select({ fingerprint: mediaCandidates.inputFingerprint })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, storyboardId),
        eq(mediaCandidates.mediaKind, "audio"),
        eq(mediaCandidates.state, "succeeded"),
        like(mediaCandidates.inputFingerprint, `${TTS_LINE_FINGERPRINT_PREFIX}%`),
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt), asc(mediaCandidates.id))
    .all();
  const facts = rows
    .map((row) => decodeTtsLineFingerprint(row.fingerprint ?? ""))
    .filter((fact): fact is ShotDialogueLineFact => fact !== null);
  const latestTaskId = facts[0]?.taskId;
  return facts.filter((fact) => fact.taskId === latestTaskId).sort((a, b) => a.startMs - b.startMs);
}
