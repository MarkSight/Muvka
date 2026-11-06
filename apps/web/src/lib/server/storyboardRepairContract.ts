/** 已有分镜修订的只读契约：源指纹、镜头身份、台词与引用保留；事务内复核后才允许保存。 */
import { createHash } from "node:crypto";
import { type MuvkaDb, projects, scriptEpisodes, storyboardAssets, storyboards } from "@muvka/db";
import { normalizeStoryboardInput, resolveStoryboardAssetRefs } from "@muvka/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { assetMentionCatalog } from "./assetMentionCatalog";
import { rowCarriesAssetRefs } from "./storyboardWrite";

type ReadDb = Pick<MuvkaDb, "select">;
export function storyboardRepairSource(db: ReadDb, projectId: string, episodeId: string) {
  const rows = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .orderBy(asc(storyboards.sceneNo), asc(storyboards.order), asc(storyboards.id))
    .all();
  const refs = rows.length
    ? db
        .select()
        .from(storyboardAssets)
        .where(
          and(
            eq(storyboardAssets.projectId, projectId),
            inArray(
              storyboardAssets.storyboardId,
              rows.map((r) => r.id),
            ),
          ),
        )
        .orderBy(
          asc(storyboardAssets.storyboardId),
          asc(storyboardAssets.order),
          asc(storyboardAssets.id),
        )
        .all()
    : [];
  const episode = db
    .select({ content: scriptEpisodes.content })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  const project = db
    .select({ durationSec: projects.episodeDurationSec })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  const authorRows = rows.map((r) => ({
    id: r.id,
    sceneNo: r.sceneNo,
    order: r.order,
    durationSec: r.durationSec,
    visualPrompt: r.visualPrompt,
    videoDesc: r.videoDesc,
    blocking: r.blocking,
    subtitle: r.subtitle,
  }));
  return {
    rows,
    refs,
    fingerprint: createHash("sha256")
      .update(JSON.stringify({ rows: authorRows, refs, episode, project }))
      .digest("hex"),
  };
}

function dialogueSignature(rows: readonly { videoDesc: unknown }[]): string {
  const segments: { speaker: string; text: string }[] = [];
  for (const row of rows) {
    const desc = (row.videoDesc ?? {}) as Record<string, unknown>;
    for (const raw of Array.isArray(desc.dialogue) ? desc.dialogue : []) {
      const d = raw as Record<string, unknown>;
      if (typeof d.line !== "string" || !d.line.trim()) continue;
      const speaker = JSON.stringify([d.characterAssetId ?? d.speaker, d.kind ?? "dialogue"]);
      const previous = segments.at(-1);
      if (previous?.speaker === speaker) previous.text += d.line;
      else segments.push({ speaker, text: d.line });
    }
  }
  return JSON.stringify(segments);
}

/** 返回修订不可违反的约束；错误不产生任何写入或模型调用。 */
export function validateStoryboardRepairRows(
  db: ReadDb,
  projectId: string,
  episodeId: string,
  rows: readonly Record<string, unknown>[],
  sourceFingerprint: string,
): string | null {
  const source = storyboardRepairSource(db, projectId, episodeId);
  if (source.fingerprint !== sourceFingerprint)
    return "The storyboard source changed during repair. Start a new repair from the current version.";
  if (source.rows.length === 0) return "Storyboard repair requires existing shots.";
  const ids = rows.flatMap((r) => (typeof r.id === "string" ? [r.id] : []));
  if (new Set(ids).size !== ids.length || source.rows.some((r) => !ids.includes(r.id)))
    return "Repair must retain every existing shot ID exactly once.";
  const normalized = rows.map((r, i) => ({ ...normalizeStoryboardInput(r, i), row: r }));
  const slots = normalized.map((r) => JSON.stringify([r.sceneNo, r.order]));
  if (new Set(slots).size !== slots.length)
    return "Repair requires a unique scene/order slot for every shot.";
  const ownIds = new Set(source.rows.map((r) => r.id));
  for (const id of ids.filter((id) => !ownIds.has(id))) {
    if (db.select({ id: storyboards.id }).from(storyboards).where(eq(storyboards.id, id)).get())
      return "Repair cannot reference a shot from another episode or project.";
  }
  for (const r of normalized.filter(
    (r) => typeof r.row.id !== "string" || !ownIds.has(String(r.row.id)),
  )) {
    if (source.rows.some((old) => old.sceneNo === r.sceneNo && old.order === r.order))
      return "New repair shots must not overwrite an existing slot.";
  }
  const sorted = [...normalized].sort((a, b) => a.sceneNo - b.sceneNo || a.order - b.order);
  if (dialogueSignature(source.rows) !== dialogueSignature(sorted))
    return "Repair must preserve all dialogue, its speakers, and its order; splitting a line across adjacent shots is allowed.";
  const catalog = assetMentionCatalog(db as MuvkaDb, projectId);
  for (const old of source.rows) {
    const row = rows.find((r) => r.id === old.id);
    if (!row) return "Repair must retain every existing shot ID.";
    if (!rowCarriesAssetRefs(row)) continue;
    const resolved = resolveStoryboardAssetRefs(row, catalog);
    const missing = source.refs.filter(
      (ref) =>
        ref.storyboardId === old.id &&
        !resolved.refs.some(
          (candidate) => candidate.assetId === ref.assetId && candidate.assetKind === ref.assetKind,
        ),
    );
    if (missing.length)
      return `Repair shot ${old.id} must preserve valid references: missing ${missing.map((ref) => `${ref.assetKind}:${ref.assetId}`).join(", ")}. Read storyboardAssets alongside the original shots and retain these structured references.`;
  }
  return null;
}
