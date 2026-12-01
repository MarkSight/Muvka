/**
 * 分镜行的兼容维护：启动时修历史遗留的提示词、重复槽位与旧引用格式，并提供按槽位 upsert
 * 分镜行的写入路径。
 *
 * 数据通道：启动修复（{@link ensureStoryboardRowsRepaired}）与分镜写入命令 → 本模块 →
 * `storyboards` 及其关联行。
 *
 * 不变量：
 *   1. 槽位由 (projectId, scriptEpisodeId, sceneNo, order) 唯一确定，重复行只留优先级最高的一条；
 *   2. 删重复行之前必须先把 `videoTracks.storyboardId` 等软引用改指到幸存行——那是普通指针、
 *      没有外键，留着悬空指针会让下次启动的旧数据回填崩掉；
 *   3. {@link upsertStoryboardRowBySlot} 是 agent/抽取写入路径，每次写入都把 `promptStatus`
 *      重置为 `unauthored`，避免旧的成功创作标记挂在被覆盖的草稿上。
 *
 * 边界：不鉴权；全表扫描只发生在启动维护里，不要在请求路径上调用。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件是分镜聚合的 maintenance 例外，注释里不得出现调用形态的表写入。
 */
import {
  type DbTransaction,
  type MuvkaDb,
  mediaCandidates,
  storyboardAssets,
  storyboards,
  videoTrackReferences,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import type { StoryboardBlocking, VideoDesc } from "@muvka/shared";
import { canonicalizeStoryboardReferences, newId } from "@muvka/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { selectMediaCandidate } from "./mediaCandidates";
import { rememberLegacyDialogueSource } from "./storyboardDialogueAudio";

/**
 * 整行只由「交付标签组」构成的行（如 `@图1 为背包版角色 @图2 为夜景版场景,`，或自损形态
 * `@图1 为@图1角色 ...`）。每个标签组都以资产类型词收尾，所以整行只由这类组拼起来时就判定为
 * 泄漏的标签行——正文行用的是 `@图N 从/内/…`，永远不会写成 `@图N 为…类型`。
 */
const LEGACY_STORYBOARD_LABEL_LINE_RE =
  /^(?:@图\d+\s*为[^\n]*?(?:角色|场景|道具|片段|音频)[ \t，,]*)+$/;

type StoryboardRow = typeof storyboards.$inferSelect;
/** 进程内标记：全部行修复只跑一次，避免每个请求重复全表扫描。 */
let repairedThisProcess = false;

/** 按槽位 upsert 分镜行的输入；`blocking`、`relatedAssetIds` 缺省表示不改这两列。 */
export interface StoryboardSlotInput {
  /** 指定行 id；不给就按槽位找现有行，找不到再新建。 */
  id?: string;
  projectId: string;
  scriptEpisodeId: string;
  episode: number;
  sceneNo: number;
  /** 槽位键之一：同集同场同 order 视为同一行。 */
  order: number;
  /** 分镜时长，单位秒。 */
  durationSec: number;
  /** 旧的视频轨指针列，可为 null；删重复行时要跟着改指（见修复逻辑）。 */
  trackId: string | null;
  visualPrompt: string;
  /** 结构化画面描述，整列覆盖；类型是 Partial 只是因为调用方可能只填其中几项。 */
  videoDesc: Partial<VideoDesc>;
  /** 走位布局；`undefined` 不动该列，空对象照样写入并把既有布局清空。 */
  blocking?: StoryboardBlocking;
  /** 关联资产 id；`undefined` 不动该列（空数组会写入，等于清空）。 */
  relatedAssetIds?: string[];
  subtitle: string;
  /** 写入时间戳，单位毫秒；新建时同时用作 createdAt，两种路径都用它做 updatedAt。 */
  timestamp: number;
}

/**
 * 按 id 或槽位 upsert 一行分镜，返回行 id 与是否新建。
 *
 * 查找顺序：给了 `id` 先按 (项目, id) 找；找不到或没给 id 时按槽位找；都没有才新建。
 * 不自己开事务，调用方负责事务边界（`storyboardWrite.ts` 在自己的事务里调用）。
 */
export function upsertStoryboardRowBySlot(
  db: MuvkaDb | DbTransaction,
  input: StoryboardSlotInput,
): { id: string; created: boolean } {
  const explicit = input.id
    ? db
        .select()
        .from(storyboards)
        .where(and(eq(storyboards.id, input.id), eq(storyboards.projectId, input.projectId)))
        .get()
    : undefined;
  const existing =
    explicit ??
    db
      .select()
      .from(storyboards)
      .where(
        and(
          eq(storyboards.projectId, input.projectId),
          eq(storyboards.scriptEpisodeId, input.scriptEpisodeId),
          eq(storyboards.sceneNo, input.sceneNo),
          eq(storyboards.order, input.order),
        ),
      )
      .get();

  const id = existing?.id ?? input.id ?? newId("sb");
  const values = {
    projectId: input.projectId,
    scriptEpisodeId: input.scriptEpisodeId,
    episode: input.episode,
    sceneNo: input.sceneNo,
    order: input.order,
    durationSec: input.durationSec,
    trackId: input.trackId,
    visualPrompt: input.visualPrompt,
    // 这是 agent/抽取的写入路径，不是标准创作服务——重置创作状态，避免旧的成功标记
    // 在 agent 覆盖草稿之后还留着。
    promptStatus: "unauthored" as const,
    videoDesc: input.videoDesc,
    ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
    ...(input.relatedAssetIds ? { relatedAssetIds: input.relatedAssetIds } : {}),
    subtitle: input.subtitle,
    updatedAt: input.timestamp,
  };

  if (existing) {
    rememberLegacyDialogueSource(db, input.projectId, existing, input.videoDesc);
    db.update(storyboards)
      .set(values)
      .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, id)))
      .run();
    return { id, created: false };
  }

  db.insert(storyboards)
    .values({
      id,
      ...values,
      createdAt: input.timestamp,
    })
    .run();
  return { id, created: true };
}

/**
 * 一次性修复历史分镜行，返回三类修复的条数：
 *  - `repairedPrompts`：`visualPrompt` 是 `[object Object]` 时，从 `videoDesc` 的
 *    visual/characterAction/scene 取第一条非空文本重建；
 *  - `canonicalizedReferences`：把旧版 `@图N` 位置引用（含自损标签行）改成规范的 `@[asset:ID]`，
 *    别名按该行 `storyboard_assets` 的顺序确定；
 *  - `removedDuplicates`：同槽位重复行只留优先级最高的一条，并把引用改指到幸存行。
 *
 * 幂等：第二遍跑不再有可修复项（测试断言 `canonicalizedReferences` 归零）。没有关联行的行
 * 保留 `@图N` 原样，留给重新生成时再规范。
 */
export function repairStoryboardRows(db: MuvkaDb): {
  repairedPrompts: number;
  removedDuplicates: number;
  canonicalizedReferences: number;
} {
  const rows = db.select().from(storyboards).all();
  let repairedPrompts = 0;
  for (const row of rows) {
    // 旧代码把对象直接拼进字符串留下了这个字面量；能从 videoDesc 还原就修，还原不了跳过。
    if (row.visualPrompt !== "[object Object]") continue;
    const repaired = promptFromVideoDesc(row.videoDesc as Partial<VideoDesc>);
    if (!repaired) continue;
    db.update(storyboards)
      .set({ visualPrompt: repaired, promptStatus: "unauthored", updatedAt: row.updatedAt })
      .where(and(eq(storyboards.projectId, row.projectId), eq(storyboards.id, row.id)))
      .run();
    row.visualPrompt = repaired;
    repairedPrompts += 1;
  }

  // 旧提示词用交付专用的 `@图N` 位置引用（还有自损的 `@图1 为@图1角色` 标签）。改写成规范的
  // `@[asset:ID]` 引用后，提示词单元格才能像其他入口一样高亮与跳转。别名按该行有序的
  // `storyboard_assets` 确定；没有关联行的行留给后续重新生成时再规范。
  let canonicalizedReferences = 0;
  for (const row of rows) {
    const prompt = row.visualPrompt;
    if (typeof prompt !== "string" || !prompt.includes("@图") || prompt.includes("@[asset:")) {
      continue;
    }
    const links = db
      .select({ assetId: storyboardAssets.assetId })
      .from(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, row.projectId),
          eq(storyboardAssets.storyboardId, row.id),
        ),
      )
      .orderBy(asc(storyboardAssets.order))
      .all();
    // 没有关联行就没有别名表，位置引用无法映射，跳过。
    if (links.length === 0) continue;
    const aliases = links.map((link, index) => ({
      token: `@图${index + 1}`,
      assetId: link.assetId,
      names: [] as string[],
    }));
    // 先删掉整行的泄漏标签行，再把 3 个以上连续换行压回 2 个。
    const stripped = prompt
      .split("\n")
      .filter((line) => !LEGACY_STORYBOARD_LABEL_LINE_RE.test(line.trim()))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const migrated = canonicalizeStoryboardReferences(stripped, aliases);
    if (migrated === prompt) continue;
    db.update(storyboards)
      .set({ visualPrompt: migrated, updatedAt: row.updatedAt })
      .where(and(eq(storyboards.projectId, row.projectId), eq(storyboards.id, row.id)))
      .run();
    row.visualPrompt = migrated;
    canonicalizedReferences += 1;
  }

  // 槽位键：没有 scriptEpisodeId 的旧行回退到 episode 号，避免它们全被分到同一组。
  const bySlot = new Map<string, StoryboardRow[]>();
  for (const row of rows) {
    const key = [
      row.projectId,
      row.scriptEpisodeId ?? `episode:${row.episode}`,
      row.sceneNo,
      row.order,
    ].join(":");
    bySlot.set(key, [...(bySlot.get(key) ?? []), row]);
  }

  const duplicateIds: string[] = [];
  const repoints: { from: string; to: string }[] = [];
  for (const group of bySlot.values()) {
    if (group.length < 2) continue;
    // 同槽位多行：只留优先级最高的一条，其余登记为重复行。
    const keep = [...group].sort(compareStoryboardKeepPriority)[0];
    for (const row of group) {
      if (row.id === keep?.id) continue;
      duplicateIds.push(row.id);
      if (keep) repoints.push({ from: row.id, to: keep.id });
    }
  }
  if (duplicateIds.length === 0) {
    return { repairedPrompts, removedDuplicates: 0, canonicalizedReferences };
  }

  // 旧的 video_tracks.storyboardId 是普通指针（无外键）。删重复行之前先把它改指到该槽位的
  // 幸存行，否则悬空指针会让下次启动的旧数据回填崩掉。
  for (const { from, to } of repoints) {
    db.update(videoTracks)
      .set({ storyboardId: to })
      .where(eq(videoTracks.storyboardId, from))
      .run();
    reparentStoryboardMediaCandidates(db, from, to);
  }

  // 先删关联行，最后删分镜主行，任何时刻都不会读到指向已删分镜的 join 行。
  db.delete(storyboardAssets).where(inArray(storyboardAssets.storyboardId, duplicateIds)).run();
  db.delete(videoTrackStoryboards)
    .where(inArray(videoTrackStoryboards.storyboardId, duplicateIds))
    .run();
  db.delete(videoTrackReferences).where(inArray(videoTrackReferences.sourceId, duplicateIds)).run();
  db.delete(storyboards).where(inArray(storyboards.id, duplicateIds)).run();

  return { repairedPrompts, removedDuplicates: duplicateIds.length, canonicalizedReferences };
}

/**
 * `media_candidates.target_id` 是软引用。早期删重复分镜时没搬走这个引用，导致完全有效的文件
 * 对后续所有分镜查询都不可见。
 *
 * 幂等：第二次跑时已经没有 from 的候选行。同一媒体类型下两条历史行都有已选候选时，保留最新的
 * 显式选择，并让幸存分镜镜像它。
 */
function reparentStoryboardMediaCandidates(db: MuvkaDb, from: string, to: string): void {
  const sourceCandidates = db
    .select()
    .from(mediaCandidates)
    .where(and(eq(mediaCandidates.targetKind, "storyboard"), eq(mediaCandidates.targetId, from)))
    .all();
  // 项目 id 从第一行候选取：同一 target 的候选必属同一项目。
  const [firstCandidate] = sourceCandidates;
  if (!firstCandidate) return;

  const projectId = firstCandidate.projectId;
  db.update(mediaCandidates)
    .set({ targetId: to })
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, from),
      ),
    )
    .run();

  const candidates = db
    .select()
    .from(mediaCandidates)
    .where(
      and(
        eq(mediaCandidates.projectId, projectId),
        eq(mediaCandidates.targetKind, "storyboard"),
        eq(mediaCandidates.targetId, to),
      ),
    )
    .all();
  for (const mediaKind of ["image", "audio"] as const) {
    const selected = candidates
      .filter(
        (candidate) =>
          candidate.mediaKind === mediaKind && candidate.selected && candidate.filePath,
      )
      .sort(
        (a, b) =>
          (b.selectedAt ?? b.createdAt) - (a.selectedAt ?? a.createdAt) ||
          b.createdAt - a.createdAt,
      )[0];
    if (!selected?.filePath) continue;

    // 删重复分镜不是「保留另一条分镜已选视觉候选」的授权。先搬引用、清掉旧选择，再让正常的
    // 选择命令去执行视觉闸门（历史行仍可以在那里被显式选中）。
    if (mediaKind === "image") {
      db.update(mediaCandidates)
        .set({ selected: false, selectedAt: null })
        .where(
          and(
            eq(mediaCandidates.projectId, projectId),
            eq(mediaCandidates.targetKind, "storyboard"),
            eq(mediaCandidates.targetId, to),
            eq(mediaCandidates.mediaKind, "image"),
          ),
        )
        .run();
      const selection = selectMediaCandidate(db, {
        projectId,
        candidateId: selected.id,
        expectedSelectedCandidateId: null,
      });
      if (!("candidate" in selection)) continue;
      db.update(storyboards)
        .set({
          imagePath: selected.filePath,
          needsImageGeneration: false,
          updatedAt: selected.selectedAt ?? selected.createdAt,
        })
        .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, to)))
        .run();
      continue;
    }

    // 非图片类型没有视觉闸门：清掉同类型旧选择后直接迁移选择并镜像到分镜行。
    db.update(mediaCandidates)
      .set({ selected: false })
      .where(
        and(
          eq(mediaCandidates.projectId, projectId),
          eq(mediaCandidates.targetKind, "storyboard"),
          eq(mediaCandidates.targetId, to),
          eq(mediaCandidates.mediaKind, mediaKind),
        ),
      )
      .run();
    db.update(mediaCandidates)
      .set({ selected: true, selectedAt: selected.selectedAt ?? selected.createdAt })
      .where(eq(mediaCandidates.id, selected.id))
      .run();

    db.update(storyboards)
      .set({ audioPath: selected.filePath, updatedAt: selected.selectedAt ?? selected.createdAt })
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, to)))
      .run();
  }
}

/** 启动维护入口：进程内只跑一次全部行修复，之后直接返回。 */
export function ensureStoryboardRowsRepaired(db: MuvkaDb): void {
  if (repairedThisProcess) return;
  repairStoryboardRows(db);
  repairedThisProcess = true;
}

/** 从旧 `videoDesc` 取第一个非空文本（visual → characterAction → scene）作提示词；都没有返回空串。 */
function promptFromVideoDesc(videoDesc: Partial<VideoDesc>): string {
  return (
    stringValue(videoDesc.visual) ||
    stringValue(videoDesc.characterAction) ||
    stringValue(videoDesc.scene)
  );
}

/**
 * 槽位重复行的保留优先级：有生成图（`imagePath`）的优先，其次 createdAt 新的，再其次 updatedAt 新的。
 * 比较器只决定谁留下，不代表内容质量高低。
 */
function compareStoryboardKeepPriority(a: StoryboardRow, b: StoryboardRow): number {
  const generatedA = a.imagePath ? 1 : 0;
  const generatedB = b.imagePath ? 1 : 0;
  if (generatedA !== generatedB) return generatedB - generatedA;
  if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
  return b.updatedAt - a.updatedAt;
}

/** 非字符串一律按空串；字符串 trim 后返回。 */
function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
