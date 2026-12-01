/**
 * 镜头对白时间轴：每句 TTS 候选在镜头内的起止时刻与音色，写入候选的 `inputFingerprint`，再读回。
 *
 * 为什么放在候选指纹里：台词起止时刻是预混与外挂 `.srt`（D-309）的唯一事实来源，必须和那份音频一起
 * 版本化；`media_candidates` 没有专用列，也不为此加表，指纹本来就是「这条结果由什么输入决定」的稳定串。
 * 边界：只读写 `media_candidates` 的音频候选行（`targetKind = storyboard`），不碰分镜本体。
 */
import { type MuvkaDb, mediaCandidates } from "@muvka/db";
import type { AudioDerivationKind } from "@muvka/shared";
import { and, desc, eq, inArray, like, sql } from "drizzle-orm";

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
  /** 实际合成请求与连接的摘要；重试只复用完全相同的请求。 */
  requestFingerprint?: string;
  /** 在镜头内的起止时刻，毫秒。 */
  startMs: number;
  endMs: number;
  /** 配音剪辑写的句：编辑哈希；未编辑句没有该键。旧解码只认必需字段，读到它也不受影响。 */
  edit?: { editHash: string };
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
    requestFingerprint: fact.requestFingerprint,
    startMs: fact.startMs,
    endMs: fact.endMs,
    // `edit` 必须留在字段序末尾：未编辑句不写该键，已有指纹串因此逐字节不变。
    ...(fact.edit ? { edit: fact.edit } : {}),
  })}`;
}

export function decodeTtsLineFingerprint(fingerprint: string): ShotDialogueLineFact | null {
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

/** 剪辑预混的衍生方式；`audio-edit:<taskId>:mix` 键只对这三种有意义。 */
const AUDIO_EDIT_DERIVATION_KINDS: ReadonlySet<string> = new Set<AudioDerivationKind>([
  "audio_trim",
  "audio_splice",
  "audio_speed",
]);
const TTS_PREMIX_FINGERPRINT_PREFIX = "tts-premix:";
const FROZEN_PREMIX_PREFIX = "tts-premix-v2:";

export function encodeTtsPremix(taskId: string, candidateIds: string[]) {
  return FROZEN_PREMIX_PREFIX + JSON.stringify({ taskId, candidateIds });
}

function frozenPremix(fingerprint: string | null) {
  if (!fingerprint?.startsWith(FROZEN_PREMIX_PREFIX)) return null;
  try {
    const data = JSON.parse(fingerprint.slice(FROZEN_PREMIX_PREFIX.length));
    if (
      typeof data.taskId !== "string" ||
      !Array.isArray(data.candidateIds) ||
      !data.candidateIds.every((id: unknown) => typeof id === "string")
    )
      return null;
    return { taskId: data.taskId as string, candidateIds: data.candidateIds as string[] };
  } catch {
    return null;
  }
}
const AUDIO_EDIT_MIX_KEY = /^audio-edit:(.+):mix$/;

/**
 * 预混候选对应的句轴任务 id：句轴的唯一事实是「当前选中预混 → 句轴任务 id → 同任务逐句指纹」，
 * 这是其中第一步的唯一解析函数。
 *
 * - `tts-premix:<taskId>` 指纹 → `taskId`（TTS 合成的预混）；
 * - 衍生方式是三种音频剪辑之一且 `derivationKey` 为 `audio-edit:<taskId>:mix` → `taskId`（剪辑预混）；
 * - 其余（含整段模式的 `:whole`、非音频衍生、逐句候选、无关联）→ `null`。
 */
export function dialogueTaskIdOfMix(row: {
  inputFingerprint: string | null;
  derivationKind: string | null;
  derivationKey: string | null;
}): string | null {
  const mix = frozenPremix(row.inputFingerprint);
  if (mix) return mix.taskId;
  if (row.inputFingerprint?.startsWith(TTS_PREMIX_FINGERPRINT_PREFIX)) {
    return row.inputFingerprint.slice(TTS_PREMIX_FINGERPRINT_PREFIX.length) || null;
  }
  if (row.derivationKind && AUDIO_EDIT_DERIVATION_KINDS.has(row.derivationKind)) {
    return AUDIO_EDIT_MIX_KEY.exec(row.derivationKey ?? "")?.[1] ?? null;
  }
  return null;
}

/** 一句台词的事实，连同承载它的逐句候选 id 与音频文件（data ref）。 */
export interface ShotDialogueLineCandidate {
  fact: ShotDialogueLineFact;
  candidateId: string;
  filePath: string | null;
}

/**
 * 按当前选中预混读取逐句时间轴（带候选 id）；恢复调用显式给 taskId，读取该任务的部分检查点。
 * 没有可核实的预混关联就返回空数组，不用最近生成的半批推测旧音频内容。
 * 同一句有多条候选时取最新一条；结果按起始时刻排序。
 */
export function loadShotDialogueLineCandidates(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  storyboardId: string,
  taskId?: string,
  mixFingerprint?: string | null,
): ShotDialogueLineCandidate[] {
  let selectedTaskId = taskId;
  let selectedFingerprint = mixFingerprint;
  if (!selectedTaskId) {
    const selected = db
      .select({
        inputFingerprint: mediaCandidates.inputFingerprint,
        derivationKind: mediaCandidates.derivationKind,
        derivationKey: mediaCandidates.derivationKey,
      })
      .from(mediaCandidates)
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "storyboard"),
          eq(mediaCandidates.targetId, storyboardId),
          eq(mediaCandidates.mediaKind, "audio"),
          eq(mediaCandidates.state, "succeeded"),
          eq(mediaCandidates.selected, true),
        ),
      )
      .get();
    selectedTaskId = (selected && dialogueTaskIdOfMix(selected)) || undefined;
    selectedFingerprint = selected?.inputFingerprint;
    if (!selectedTaskId) return [];
  }
  const frozen = frozenPremix(selectedFingerprint ?? null);
  const rows = db
    .select({
      candidateId: mediaCandidates.id,
      filePath: mediaCandidates.filePath,
      fingerprint: mediaCandidates.inputFingerprint,
    })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, storyboardId),
        eq(mediaCandidates.mediaKind, "audio"),
        eq(mediaCandidates.state, "succeeded"),
        like(mediaCandidates.inputFingerprint, `${TTS_LINE_FINGERPRINT_PREFIX}%`),
        frozen ? inArray(mediaCandidates.id, frozen.candidateIds) : undefined,
      ),
    )
    .orderBy(desc(mediaCandidates.createdAt), desc(sql`rowid`))
    .all();
  const latestByLine = new Map<string, ShotDialogueLineCandidate>();
  for (const row of rows) {
    const fact = decodeTtsLineFingerprint(row.fingerprint ?? "");
    if (fact && fact.taskId === selectedTaskId && !latestByLine.has(fact.lineId)) {
      latestByLine.set(fact.lineId, { fact, candidateId: row.candidateId, filePath: row.filePath });
    }
  }
  return [...latestByLine.values()].sort((a, b) => a.fact.startMs - b.fact.startMs);
}

/** 逐句时间轴（只要事实）：{@link loadShotDialogueLineCandidates} 的投影，读取实现只有一份。 */
export function loadShotDialogueLines(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  storyboardId: string,
  taskId?: string,
): ShotDialogueLineFact[] {
  return loadShotDialogueLineCandidates(db, projectId, storyboardId, taskId).map(
    (item) => item.fact,
  );
}

/** 分镜音频候选在候选条里的角色：`line` 逐句行只在剪辑器里出现，`mix` 才是可选用的结果。 */
export interface StoryboardAudioRole {
  audioRole: "line" | "mix";
  /** `lines` 有句轴、逐句编辑；`whole` 没有句轴、整段编辑；`null` 不可编辑（逐句行、未成功的候选）。 */
  audioEditMode: "lines" | "whole" | null;
}

/**
 * 一个分镜全部音频候选的角色读模型，服务端按 {@link dialogueTaskIdOfMix} 与句轴计算：
 * 指纹以 `tts-line:` 开头的是逐句行；其余是预混，成功的预混若解析得到句轴任务且该任务的逐句行存在则可逐句编辑，
 * 否则按整段编辑；没成功的候选不可编辑。
 */
export function listStoryboardAudioRoles(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  storyboardId: string,
): Map<string, StoryboardAudioRole> {
  const rows = db
    .select({
      id: mediaCandidates.id,
      state: mediaCandidates.state,
      inputFingerprint: mediaCandidates.inputFingerprint,
      derivationKind: mediaCandidates.derivationKind,
      derivationKey: mediaCandidates.derivationKey,
    })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, storyboardId),
        eq(mediaCandidates.mediaKind, "audio"),
      ),
    )
    .all();
  const hasAxis = new Map<string, boolean>();
  const result = new Map<string, StoryboardAudioRole>();
  for (const row of rows) {
    if (row.inputFingerprint?.startsWith(TTS_LINE_FINGERPRINT_PREFIX)) {
      result.set(row.id, { audioRole: "line", audioEditMode: null });
      continue;
    }
    if (row.state !== "succeeded") {
      result.set(row.id, { audioRole: "mix", audioEditMode: null });
      continue;
    }
    const taskId = dialogueTaskIdOfMix(row);
    let lines = false;
    if (taskId) {
      if (!hasAxis.has(taskId)) {
        hasAxis.set(
          taskId,
          loadShotDialogueLineCandidates(db, projectId, storyboardId, taskId).length > 0,
        );
      }
      lines = hasAxis.get(taskId) === true;
    }
    result.set(row.id, { audioRole: "mix", audioEditMode: lines ? "lines" : "whole" });
  }
  return result;
}
