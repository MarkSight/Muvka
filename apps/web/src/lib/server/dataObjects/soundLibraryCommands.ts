/**
 * 项目音效素材库命令口：`soundLibraryEntries` 的唯一写 owner。
 *
 * 隔离：每个命令先取 `context.projectId`，缺失返回 `invalid_input`；所有读写都带 `projectId`
 * 条件。声音字节只经 audio 媒体版本持有（先落盘登记版本，再登记条目），这里不碰文件路径。
 * 授权：只收 own / cc0 / cc_by / commercial_license，`cc_by` 必须署名，由 shared
 * `SoundLicenseSchema` 校验，库层 CHECK 兜底。
 * 幂等：带 `recipeId` 的条目按 (项目, 配方, 配方版本) 复用既有行；配方升级是新条目。
 * 被 `ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现调用形态的表写入。
 */

import { type MarkArtLandDb, mediaAssetVersions, soundLibraryEntries } from "@markartland/db";
import {
  type SoundLibraryLayer,
  type SoundLibrarySource,
  SoundLicenseSchema,
  type SoundListeningReview,
  type SoundModelInfo,
  newId,
  now,
} from "@markartland/shared";
import { and, eq } from "drizzle-orm";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

/** 登记条目的入参；时长单位 ms，响度 LUFS，真峰值 dBTP，采样率 Hz。 */
export type SoundEntryInput = {
  mediaVersionId: string;
  layer: SoundLibraryLayer;
  category: string;
  source: SoundLibrarySource;
  license: unknown;
  tags?: string[];
  title?: string;
  titleKey?: string | null;
  durationMs?: number | null;
  loopable?: boolean;
  loopStartMs?: number | null;
  loopEndMs?: number | null;
  integratedLufs?: number | null;
  truePeakDb?: number | null;
  sampleRateHz?: number | null;
  channels?: number | null;
  recipeId?: string | null;
  recipeVersion?: number | null;
  modelInfo?: SoundModelInfo | null;
  qaState?: "passed" | "failed";
  qaReport?: Record<string, unknown> | null;
};

function inProject(db: MarkArtLandDb, projectId: string, id: string) {
  return db
    .select()
    .from(soundLibraryEntries)
    .where(and(eq(soundLibraryEntries.projectId, projectId), eq(soundLibraryEntries.id, id)))
    .get();
}

/**
 * 登记一条素材。
 *
 * 媒体版本不是库里的 audio 版本 → `invalid_relation`；授权不合规（含 NC / ND / 未知 / 缺署名）→
 * `invalid_input`。同配方同版本已登记时返回既有行且 `reused: true`。新条目默认未听审。
 */
export function registerSoundEntry(
  db: MarkArtLandDb,
  context: OperationContext,
  input: SoundEntryInput,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const license = SoundLicenseSchema.safeParse(input.license);
  if (!license.success)
    return domainFailure("invalid_input", "license must be own, cc0, cc_by or commercial_license");
  if (!input.category.trim()) return domainFailure("invalid_input", "category is required");
  const version = db
    .select({ mediaKind: mediaAssetVersions.mediaKind })
    .from(mediaAssetVersions)
    .where(eq(mediaAssetVersions.id, input.mediaVersionId))
    .get();
  if (!version || version.mediaKind !== "audio")
    return domainFailure(
      "invalid_relation",
      "Entry must reference an existing audio media version",
    );
  if (input.recipeId) {
    const existing = db
      .select()
      .from(soundLibraryEntries)
      .where(
        and(
          eq(soundLibraryEntries.projectId, projectId),
          eq(soundLibraryEntries.recipeId, input.recipeId),
          eq(soundLibraryEntries.recipeVersion, input.recipeVersion ?? 0),
        ),
      )
      .get();
    if (existing) return domainSuccess(existing, [], { reused: true });
  }
  const row = {
    id: newId("snd"),
    projectId,
    mediaVersionId: input.mediaVersionId,
    layer: input.layer,
    category: input.category.trim(),
    tags: input.tags ?? [],
    title: input.title ?? "",
    titleKey: input.titleKey ?? null,
    durationMs: input.durationMs ?? null,
    loopable: input.loopable ?? false,
    loopStartMs: input.loopStartMs ?? null,
    loopEndMs: input.loopEndMs ?? null,
    integratedLufs: input.integratedLufs ?? null,
    truePeakDb: input.truePeakDb ?? null,
    sampleRateHz: input.sampleRateHz ?? null,
    channels: input.channels ?? null,
    source: input.source,
    recipeId: input.recipeId ?? null,
    recipeVersion: input.recipeId ? (input.recipeVersion ?? 0) : null,
    modelInfo: input.modelInfo ?? null,
    license: license.data,
    qaState: input.qaState ?? "passed",
    qaReport: input.qaReport ?? null,
    listeningReview: "unreviewed",
    state: "active",
    createdAt: now(),
  };
  db.insert(soundLibraryEntries).values(row).run();
  return domainSuccess(row, []);
}

/** 读一条素材；不属于当前项目 → `not_found`。 */
export function getSoundEntry(db: MarkArtLandDb, context: OperationContext, id: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = inProject(db, projectId, id);
  return row ? domainSuccess(row, []) : domainFailure("not_found", "Sound entry not found");
}

/** 列出项目内素材，可按层、类别、状态过滤，按创建时间与 id 稳定排序；缺 projectId 返回空数组。 */
export function listSoundEntries(
  db: MarkArtLandDb,
  context: OperationContext,
  filter: { layer?: SoundLibraryLayer; category?: string; state?: "active" | "retired" } = {},
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return [];
  const conditions = [eq(soundLibraryEntries.projectId, projectId)];
  if (filter.layer) conditions.push(eq(soundLibraryEntries.layer, filter.layer));
  if (filter.category) conditions.push(eq(soundLibraryEntries.category, filter.category));
  if (filter.state) conditions.push(eq(soundLibraryEntries.state, filter.state));
  return db
    .select()
    .from(soundLibraryEntries)
    .where(and(...conditions))
    .orderBy(soundLibraryEntries.createdAt, soundLibraryEntries.id)
    .all();
}

/** 记录人工听审结论；结论不变时 `reused: true`。 */
export function setListeningReview(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  review: SoundListeningReview,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = inProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Sound entry not found");
  if (row.listeningReview === review) return domainSuccess(row, [], { reused: true });
  db.update(soundLibraryEntries)
    .set({ listeningReview: review })
    .where(and(eq(soundLibraryEntries.projectId, projectId), eq(soundLibraryEntries.id, id)))
    .run();
  return domainSuccess({ ...row, listeningReview: review }, []);
}

/** 停用素材（不可再被新混音选中，字节回收交给媒体版本 GC）；已停用时 `reused: true`。 */
export function retireSoundEntry(db: MarkArtLandDb, context: OperationContext, id: string) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const row = inProject(db, projectId, id);
  if (!row) return domainFailure("not_found", "Sound entry not found");
  if (row.state === "retired") return domainSuccess(row, [], { reused: true });
  db.update(soundLibraryEntries)
    .set({ state: "retired" })
    .where(and(eq(soundLibraryEntries.projectId, projectId), eq(soundLibraryEntries.id, id)))
    .run();
  return domainSuccess({ ...row, state: "retired" }, []);
}
