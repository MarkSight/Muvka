/**
 * 项目级素材选择命令口：`projectSoundChoices` 的唯一写 owner。
 *
 * 场景「换一张床」、单集「换一首 / 不要配乐」都是同一目标 (种类, 键, 类别) 上的覆盖写，
 * 一个目标一行。隔离：所有读写带 `projectId`；所选条目必须是本项目的 active 条目，且层与目标
 * 种类相符（`scene_bed` 对应 `ambient`，`episode_music` 对应 `music`）。
 * 场景床不能被关闭（环境声底噪是混音的下限），只有配乐可以显式关闭。
 * 被 `ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现调用形态的表写入。
 */

import { type MarkArtLandDb, projectSoundChoices, soundLibraryEntries } from "@markartland/db";
import { type ProjectSoundChoiceTarget, newId, now } from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/** 选择目标：场景床的 `targetKey` 是场景键、`category` 是素材类别；配乐的 `targetKey` 是剧集 id。 */
export type SoundChoiceTarget = {
  targetKind: ProjectSoundChoiceTarget;
  targetKey: string;
  category?: string;
};

const LAYER_FOR_TARGET: Record<ProjectSoundChoiceTarget, string> = {
  scene_bed: "ambient",
  episode_music: "music",
};

function targetCondition(projectId: string, target: SoundChoiceTarget) {
  return and(
    eq(projectSoundChoices.projectId, projectId),
    eq(projectSoundChoices.targetKind, target.targetKind),
    eq(projectSoundChoices.targetKey, target.targetKey),
    eq(projectSoundChoices.category, target.category ?? ""),
  );
}

/**
 * 设定一个目标的选择：`entryId` 为条目 id 表示选定它，为 null 表示显式关闭（仅配乐）。
 *
 * 条目不属于本项目 → `not_found`；条目已停用或层与目标不符 → `invalid_relation`；
 * 关闭场景床 → `invalid_input`。已有该目标的行时原地覆盖。
 */
export function setProjectSoundChoice(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SoundChoiceTarget & { entryId: string | null },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (!input.targetKey.trim()) return domainFailure("invalid_input", "targetKey is required");
  if (input.entryId === null && input.targetKind === "scene_bed")
    return domainFailure("invalid_input", "A scene bed cannot be turned off");
  if (input.entryId !== null) {
    const entry = db
      .select()
      .from(soundLibraryEntries)
      .where(
        and(
          eq(soundLibraryEntries.projectId, projectId),
          eq(soundLibraryEntries.id, input.entryId),
        ),
      )
      .get();
    if (!entry) return domainFailure("not_found", "Sound entry not found");
    if (entry.state !== "active" || entry.layer !== LAYER_FOR_TARGET[input.targetKind])
      return domainFailure(
        "invalid_relation",
        "Entry is retired or its layer does not fit the target",
      );
  }
  const values = {
    entryId: input.entryId,
    disabled: input.entryId === null,
    updatedAt: now(),
  };
  const existing = db
    .select()
    .from(projectSoundChoices)
    .where(targetCondition(projectId, input))
    .get();
  if (existing) {
    db.update(projectSoundChoices).set(values).where(targetCondition(projectId, input)).run();
    return domainSuccess({ ...existing, ...values }, []);
  }
  const row = {
    id: newId("sch"),
    projectId,
    targetKind: input.targetKind,
    targetKey: input.targetKey,
    category: input.category ?? "",
    ...values,
  };
  db.insert(projectSoundChoices).values(row).run();
  return domainSuccess(row, []);
}

/** 清除一个目标的选择（回到自动挑选）；本来就没有选择时 `reused: true`。 */
export function clearProjectSoundChoice(
  db: MarkArtLandDb,
  context: OperationContext,
  target: SoundChoiceTarget,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const existing = db
    .select()
    .from(projectSoundChoices)
    .where(targetCondition(projectId, target))
    .get();
  if (!existing) return domainSuccess(null, [], { reused: true });
  db.delete(projectSoundChoices).where(targetCondition(projectId, target)).run();
  return domainSuccess(existing, []);
}

/** 列出项目内全部选择，按目标稳定排序；缺 projectId 返回空数组。 */
export function listProjectSoundChoices(db: MarkArtLandDb, context: OperationContext) {
  const projectId = projectIdFrom(context);
  if (!projectId) return [];
  return db
    .select()
    .from(projectSoundChoices)
    .where(eq(projectSoundChoices.projectId, projectId))
    .orderBy(
      projectSoundChoices.targetKind,
      projectSoundChoices.targetKey,
      projectSoundChoices.category,
    )
    .all();
}
