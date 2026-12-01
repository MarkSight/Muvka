import { createHash } from "node:crypto";
import { type DbTransaction, type MuvkaDb, mediaCandidates } from "@muvka/db";
import { storyboardDialogueLines } from "@muvka/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { backfillSelectedCandidate } from "./mediaCandidates";
import { dialogueTaskIdOfMix, loadShotDialogueLines } from "./shotDialogueTimeline";

interface DialogueRow {
  id: string;
  videoDesc: unknown;
  audioPath: string | null;
}

/** 固定字段顺序，不让格式、空句或画面修改影响配音身份。 */
export function dialogueSourceHash(videoDesc: unknown): string {
  const lines = storyboardDialogueLines(videoDesc).map((entry) => [
    entry.characterAssetId,
    entry.speaker.trim(),
    entry.kind.trim(),
    entry.line,
  ]);
  return createHash("sha256").update(JSON.stringify(lines)).digest("hex");
}

/** 当前采用的录音才能证明当前对白。旧的逐句录音仍可按合成文本核对。 */
export function staleDialogueAudioIds(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  rows: readonly DialogueRow[],
): Set<string> {
  const recorded = rows.filter((row) => row.audioPath);
  const stale = new Set<string>();
  if (!recorded.length) return stale;
  const mixes = db
    .select({
      targetId: mediaCandidates.targetId,
      filePath: mediaCandidates.filePath,
      dialogueSourceHash: mediaCandidates.dialogueSourceHash,
      inputFingerprint: mediaCandidates.inputFingerprint,
      derivationKind: mediaCandidates.derivationKind,
      derivationKey: mediaCandidates.derivationKey,
    })
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.mediaKind, "audio"),
        eq(mediaCandidates.selected, true),
        inArray(
          mediaCandidates.targetId,
          recorded.map((row) => row.id),
        ),
      ),
    )
    .all();
  const byShot = new Map(mixes.map((mix) => [mix.targetId, mix]));
  for (const row of recorded) {
    const mix = byShot.get(row.id);
    if (!mix || mix.filePath !== row.audioPath) continue;
    if (mix.dialogueSourceHash) {
      if (mix.dialogueSourceHash !== dialogueSourceHash(row.videoDesc)) stale.add(row.id);
      continue;
    }
    const taskId = dialogueTaskIdOfMix(mix);
    // 早期项目可能仅保存录音，没有结构化台词。只有明确保存过的对白才可用于比对。
    if (!taskId || !Array.isArray((row.videoDesc as { dialogue?: unknown } | null)?.dialogue))
      continue;
    const facts = loadShotDialogueLines(db, projectId, row.id, taskId);
    const current = storyboardDialogueLines(row.videoDesc);
    if (
      facts.length &&
      (facts.length !== current.length ||
        facts.some((fact, index) => fact.text.trim() !== current[index]?.line))
    )
      stale.add(row.id);
  }
  return stale;
}

/** 首次修改旧分镜的对白时，给已有录音留下修改前的来源。撤回编辑后可再次采用它。 */
export function rememberLegacyDialogueSource(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  row: DialogueRow & { updatedAt: number },
  nextDesc: unknown,
) {
  if (!row.audioPath) return;
  const original = dialogueSourceHash(row.videoDesc);
  if (original === dialogueSourceHash(nextDesc)) return;
  backfillSelectedCandidate(db as MuvkaDb, {
    projectId,
    targetKind: "storyboard",
    targetId: row.id,
    mediaKind: "audio",
    filePath: row.audioPath,
    createdAt: row.updatedAt,
  });
  // 不能把已有逐句记录证实过期的旧配音重新标成匹配当前台词。
  if (staleDialogueAudioIds(db, projectId, [row]).has(row.id)) return;
  db.update(mediaCandidates)
    .set({ dialogueSourceHash: original })
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, row.id),
        eq(mediaCandidates.mediaKind, "audio"),
        eq(mediaCandidates.selected, true),
        eq(mediaCandidates.filePath, row.audioPath),
        isNull(mediaCandidates.dialogueSourceHash),
      ),
    )
    .run();
}
