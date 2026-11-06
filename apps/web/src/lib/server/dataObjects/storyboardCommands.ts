/**
 * 故事板（`storyboards`、`storyboardAssets`）的命令口与计划投影写入器。
 *
 * 数据通道：生产计划投影（`productionPlanProjector`）/ 剧集修订恢复（`episodeRevisionCommands`）
 * → 本模块 → `storyboards` 与 `storyboardAssets`。
 * 边界：本模块不注册任务、不调 provider；`writeStoryboards`、`editStoryboard`、
 * `deleteStoryboards` 把校验与多行写入委托给 `storyboardWrite` 与 `mediaMutations`，
 * 这里只做项目范围入口和结果包装。
 * 事务：投影写入器接受调用方的事务句柄，由投影器保证一次修订内的行一起提交；
 * {@link replaceStoryboardAssetRefs} 需要时自己开事务，见 {@link withRelationTransaction}。
 * 不变量：
 *   1. 结构引用（`sceneAssetId`、`characterBindings`、`propAssetIds`）必须与
 *      `associatedAssetsIds` 的投影一致，校验必须和写入在同一个事务里做，避免读到中间态；
 *   2. 投影写入器默认不动已生成的结果，只有显式 `resetGenerated` 才清图片/音频路径与生成状态；
 *   3. {@link detachProjectedStoryboards} 只解绑，不删故事板行也不删媒体候选。
 * 隔离：所有查询都带 `projectId`，资产引用逐个按项目校验。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * `storyboards`、`storyboardAssets`、`imageFlows`、`mediaCandidates` 的写 owner 之一，
 * 注释里不得出现调用形态的表写入。
 */

import {
  type DbTransaction,
  type MuvkaDb,
  assets,
  derivedAssets,
  scriptEpisodes,
  storyboardAssets,
  storyboards,
  videoTrackStoryboards,
  videoTracks,
} from "@muvka/db";
import {
  StoryboardBlockingSchema,
  newId,
  now,
  projectChange,
  projectStoryboardRowAssociatedAssetIds,
  roundStoryboardDurationSec,
} from "@muvka/shared";
import type { TaskCenter } from "@muvka/tasks";
import { and, eq, inArray } from "drizzle-orm";
import {
  type MentionIssues,
  assetMentionCatalog,
  mentionIssueDetails,
} from "../assetMentionCatalog";
import { deleteStoryboardRows } from "../mediaMutations";
import {
  collectCandidateStoryboardPlanFindings,
  collectStoryboardPlanFindings,
  storyboardPlanRepairHints,
} from "../storyboardPlanFindings";
import type { StoryboardPlanFinding } from "../storyboardPlanValidator";
import { validateStoryboardRepairRows } from "../storyboardRepairContract";
import {
  type StoryboardEditPatch,
  applyStoryboardEdit,
  canonicalizeStoryboardTexts,
  mergeMentionIssues,
  orderStoryboardAssetRefs,
  replaceStoryboardAssets,
  writeEpisodeStoryboardRows,
} from "../storyboardWrite";
import { type OperationContext, domainFailure, domainSuccess } from "./contracts";

type Ref = { assetId: string; assetKind: "asset" | "derived_asset" };
type RelationDb = Pick<MuvkaDb, "select" | "insert" | "update" | "delete">;
type TransactionalRelationDb = RelationDb & {
  transaction<T>(callback: (tx: RelationDb) => T): T;
};

/**
 * 计划投影专用写入器：显式接受外层事务句柄，让投影器用一次剧集修订把整批行一起提交。
 * 更新时默认不碰已生成的路径与候选，除非调用方显式传 `resetGenerated`。
 * 返回 `changed: false` 表示这一行的字段与库里完全一致，没必要写。
 */
export function upsertProjectedStoryboard(
  db: RelationDb,
  input: typeof storyboards.$inferInsert,
  resetGenerated: boolean,
) {
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, input.id)))
    .get();
  if (!current) {
    db.insert(storyboards).values(input).run();
    return { created: true, changed: true };
  }
  const { id: _id, projectId: _projectId, createdAt: _createdAt, ...patch } = input;
  const resetPatch = resetGenerated
    ? {
        imagePath: null,
        generationState: "idle",
        failureReason: null,
        audioPath: null,
        audioState: "idle",
        audioError: null,
      }
    : {};
  const next = { ...patch, ...resetPatch };
  if (
    Object.entries(next).every(
      ([key, value]) =>
        JSON.stringify((current as Record<string, unknown>)[key]) === JSON.stringify(value),
    )
  ) {
    return { created: false, changed: false };
  }
  db.update(storyboards)
    .set(next)
    .where(and(eq(storyboards.projectId, input.projectId), eq(storyboards.id, input.id)))
    .run();
  return { created: false, changed: true };
}

/**
 * 整体替换一个故事板的资产关联行的顺序与集合（先删后插）。
 * 顺序与内容都没变时返回 false 且不写库；顺序变了也算改动（`order` 列参与比较）。
 */
export function replaceProjectedStoryboardAssets(
  db: RelationDb,
  projectId: string,
  storyboardId: string,
  desiredRefs: Array<{ assetId: string; assetKind: "asset" | "derived_asset" }>,
) {
  // 与手动写入同序（场景优先、其次角色），前 2 位才是必需视觉参考。
  const refs = orderStoryboardAssetRefs(desiredRefs, assetMentionCatalog(db, projectId));
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(storyboardAssets.order)
    .all();
  if (JSON.stringify(current) === JSON.stringify(refs)) return false;
  db.delete(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .run();
  for (const [order, ref] of refs.entries()) {
    db.insert(storyboardAssets)
      .values({
        id: newId("sba"),
        projectId,
        storyboardId,
        assetId: ref.assetId,
        assetKind: ref.assetKind,
        order,
      })
      .run();
  }
  return true;
}

/** 剥离已退役的投影行：删掉它们的资产关联并清空轨归属，媒体候选保留。 */
export function detachProjectedStoryboards(
  db: RelationDb,
  projectId: string,
  storyboardIds: string[],
) {
  if (storyboardIds.length === 0) return;
  db.delete(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        inArray(storyboardAssets.storyboardId, storyboardIds),
      ),
    )
    .run();
  db.update(storyboards)
    .set({ trackId: null, relatedAssetIds: [], updatedAt: now() })
    .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, storyboardIds)))
    .run();
}

function projectIdFrom(context: OperationContext) {
  return context.projectId?.trim() || null;
}

interface StructuredCharacterBinding {
  /** 角色基础资产 id；必须指向本项目 `type = "character"` 的资产。 */
  characterAssetId: string;
  /** 实际出镜的有效资产；缺省表示就用基础资产。 */
  effectiveAssetId?: string;
  /** `effectiveAssetId` 指向基础资产还是衍生资产。 */
  effectiveAssetKind: "asset" | "derived_asset";
  /** 该集的状态备注，自由文本，允许空串。 */
  stateNote: string;
}

/**
 * 从 `structured` 的 `characterBindings` 里解出结构化的角色绑定。
 *
 * 返回 `[]` 表示没写这个字段（旧行），返回 `null` 表示写了但形状不对 —— 这两种要分开：
 * 前者按空处理，后者必须让调用方拒绝写入。
 */
function structuredBindings(value: unknown): StructuredCharacterBinding[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const bindings: StructuredCharacterBinding[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    if (
      typeof record.characterAssetId !== "string" ||
      (record.effectiveAssetId !== undefined && typeof record.effectiveAssetId !== "string") ||
      (record.effectiveAssetKind !== "asset" && record.effectiveAssetKind !== "derived_asset")
    ) {
      return null;
    }
    bindings.push({
      characterAssetId: record.characterAssetId,
      ...(typeof record.effectiveAssetId === "string"
        ? { effectiveAssetId: record.effectiveAssetId }
        : {}),
      effectiveAssetKind: record.effectiveAssetKind,
      stateNote: typeof record.stateNote === "string" ? record.stateNote : "",
    });
  }
  return bindings;
}

/**
 * 逐行校验结构化的关系引用，必须和写这些行的调用共用同一个事务 —— 校验通过到落库之间不能再
 * 有别的写入改变资产表。
 *
 * 检查项：`sceneAssetId` 必须是本项目 `type = "scene"` 的资产；`characterBindings` 的基础资产
 * 必须是 `character`，衍生有效资产必须挂在它自己的基础角色下；`propAssetIds` 必须都是 `prop`；
 * 有版本的 `blocking` 里每个非空演员都要落在有效角色绑定集合内；显式给的 `associatedAssetsIds`
 * 必须与 `projectStoryboardRowAssociatedAssetIds` 的投影逐位相等。
 * 返回 `null` 表示通过，否则是第一条失败原因（调用方当 `invalid_relation` 的消息用）。
 */
export function validateStructuredStoryboardRows(
  db: RelationDb,
  projectId: string,
  rows: readonly Record<string, unknown>[],
): string | null {
  const baseRows = db.select().from(assets).where(eq(assets.projectId, projectId)).all();
  const baseById = new Map(baseRows.map((asset) => [asset.id, asset]));
  const derivedRows = db
    .select()
    .from(derivedAssets)
    .where(eq(derivedAssets.projectId, projectId))
    .all();
  const derivedById = new Map(derivedRows.map((asset) => [asset.id, asset]));

  for (const [index, row] of rows.entries()) {
    const sceneAssetId = row.sceneAssetId;
    if (sceneAssetId !== undefined) {
      if (typeof sceneAssetId !== "string" || baseById.get(sceneAssetId)?.type !== "scene") {
        return `Storyboard row ${index} sceneAssetId must reference a project scene asset`;
      }
    }
    const bindings = structuredBindings(row.characterBindings);
    if (!bindings) return `Storyboard row ${index} has invalid characterBindings`;
    const effectiveCharacterIds = new Set<string>();
    for (const binding of bindings) {
      const base = baseById.get(binding.characterAssetId);
      if (base?.type !== "character") {
        return `Storyboard row ${index} characterAssetId must reference a project character asset`;
      }
      const effectiveId = binding.effectiveAssetId ?? binding.characterAssetId;
      if (binding.effectiveAssetKind === "derived_asset") {
        const derived = derivedById.get(effectiveId);
        if (!derived || derived.baseAssetId !== binding.characterAssetId) {
          return `Storyboard row ${index} derived character binding does not belong to its base character`;
        }
      } else if (baseById.get(effectiveId)?.type !== "character") {
        return `Storyboard row ${index} effective character asset is invalid`;
      }
      effectiveCharacterIds.add(effectiveId);
    }
    const propAssetIds = row.propAssetIds ?? [];
    if (!Array.isArray(propAssetIds) || propAssetIds.some((id) => typeof id !== "string")) {
      return `Storyboard row ${index} has invalid propAssetIds`;
    }
    for (const propAssetId of propAssetIds as string[]) {
      if (baseById.get(propAssetId)?.type !== "prop") {
        return `Storyboard row ${index} propAssetIds must reference project prop assets`;
      }
    }

    const blocking = StoryboardBlockingSchema.safeParse(row.blocking ?? {});
    if (!blocking.success) return `Storyboard row ${index} has invalid blocking`;
    if ("version" in blocking.data) {
      for (const actor of blocking.data.actors) {
        if (actor.assetId !== null && !effectiveCharacterIds.has(actor.assetId)) {
          return `Storyboard row ${index} blocking actor does not match an effective character binding`;
        }
      }
    }

    const projected = projectStoryboardRowAssociatedAssetIds({
      ...(typeof sceneAssetId === "string" ? { sceneAssetId } : {}),
      characterBindings: bindings,
      propAssetIds: propAssetIds as string[],
    });
    if (
      row.associatedAssetsIds !== undefined &&
      (!Array.isArray(row.associatedAssetsIds) ||
        row.associatedAssetsIds.length !== projected.length ||
        row.associatedAssetsIds.some((id, position) => id !== projected[position]))
    ) {
      return `Storyboard row ${index} associatedAssetsIds conflicts with structured references`;
    }
  }
  return null;
}

/**
 * 建一条故事板行：字段缺省值在这里补齐（时长 3 秒、`generationState: "idle"` 等），
 * `scriptEpisodeId`、`trackId` 与 `relatedAssetIds` 逐个按项目校验，不通过返回
 * `invalid_relation`。项目 id 缺失返回 `invalid_input`。
 * 注意：`relatedAssetIds` 只校验「在本项目里存在」，不校验资产类型，也不做结构化引用
 * （场景/角色/道具）与 `associatedAssetsIds` 的一致性校验；需要这些约束的路径走
 * {@link writeStoryboards}。
 */
export function createStoryboard(
  db: RelationDb,
  context: OperationContext,
  input: Partial<typeof storyboards.$inferInsert> & { order: number },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  if (
    input.scriptEpisodeId &&
    !db
      .select({ id: scriptEpisodes.id })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, input.scriptEpisodeId)),
      )
      .get()
  )
    return domainFailure("invalid_relation", "Episode does not belong to project");
  if (
    input.trackId &&
    !db
      .select({ id: videoTracks.id })
      .from(videoTracks)
      .where(and(eq(videoTracks.projectId, projectId), eq(videoTracks.id, input.trackId)))
      .get()
  )
    return domainFailure("invalid_relation", "Track does not belong to project");
  if (
    input.relatedAssetIds?.some(
      (id) =>
        !db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), eq(assets.id, id)))
          .get(),
    )
  )
    return domainFailure("invalid_relation", "Related asset does not belong to project");
  const row = {
    id: input.id ?? newId("stb"),
    projectId,
    scriptEpisodeId: input.scriptEpisodeId ?? null,
    episode: input.episode ?? 1,
    sceneNo: input.sceneNo ?? 0,
    order: input.order,
    durationSec: roundStoryboardDurationSec(input.durationSec ?? 3),
    trackId: input.trackId ?? null,
    visualPrompt: input.visualPrompt ?? "",
    videoDesc: input.videoDesc ?? {},
    relatedAssetIds: input.relatedAssetIds ?? [],
    imagePath: input.imagePath ?? null,
    needsImageGeneration: input.needsImageGeneration ?? true,
    generationState: input.generationState ?? "idle",
    failureReason: input.failureReason ?? null,
    retries: input.retries ?? [],
    subtitle: input.subtitle ?? "",
    audioPath: input.audioPath ?? null,
    audioState: input.audioState ?? "idle",
    audioError: input.audioError ?? null,
    createdAt: input.createdAt ?? now(),
    updatedAt: input.updatedAt ?? now(),
  };
  db.insert(storyboards).values(row).run();
  return domainSuccess(row, [projectChange("storyboards", { projectId, objectId: row.id })]);
}

/** 校验故事板存在且每个引用都指向本项目对应表里的行；通过返回 null，否则是失败结果。 */
function validate(db: RelationDb, projectId: string, storyboardId: string, refs: Ref[]) {
  const board = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
    .get();
  if (!board) return domainFailure("not_found", "Storyboard not found");
  for (const ref of refs) {
    const table = ref.assetKind === "asset" ? assets : derivedAssets;
    if (
      !db
        .select({ id: table.id })
        .from(table)
        .where(and(eq(table.projectId, projectId), eq(table.id, ref.assetId)))
        .get()
    )
      return domainFailure("invalid_relation", `Invalid ${ref.assetKind} reference`);
  }
  return null;
}

/**
 * 整体替换一个故事板的资产引用，并同步行上的 `relatedAssetIds` 反范式数组。
 *
 * 校验与两处写入在同一个事务里；引用按 `(assetId, assetKind)` 去重但保留首次出现的顺序。
 * 只动这个故事的关联行，不动生成结果。
 */
export function replaceStoryboardAssetRefs(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  refs: Ref[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return withRelationTransaction(db, (tx) => {
    const invalid = validate(tx, projectId, storyboardId, refs);
    if (invalid) return invalid;
    const unique = orderStoryboardAssetRefs(
      refs.filter(
        (ref, index) =>
          refs.findIndex(
            (candidate) =>
              candidate.assetId === ref.assetId && candidate.assetKind === ref.assetKind,
          ) === index,
      ),
      assetMentionCatalog(tx, projectId),
    );
    replaceStoryboardAssets(tx, projectId, storyboardId, unique);
    tx.update(storyboards)
      .set({ relatedAssetIds: unique.map((ref) => ref.assetId) })
      .where(and(eq(storyboards.projectId, projectId), eq(storyboards.id, storyboardId)))
      .run();
    return domainSuccess({ count: unique.length, refs: unique }, [
      projectChange("storyboards", { projectId, objectId: storyboardId }),
    ]);
  });
}

/**
 * 需要时才开事务：拿到的是普通连接就自己开一个，拿到的是事务句柄就直接用。
 * SQLite 不支持嵌套事务，画布与批量写入已经在外层事务里，这里必须复用而不是再开。
 */
function withRelationTransaction<T>(db: RelationDb, callback: (tx: RelationDb) => T): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalRelationDb).transaction(callback);
  }
  // 画布与批量的故事板写入已经运行在事务里。
  return callback(db);
}

/** 追加一个资产引用；已有引用原样保留，顺序为「原有 + 新的」。 */
export function linkStoryboardAsset(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  ref: Ref,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(storyboardAssets.order)
    .all() as Ref[];
  return replaceStoryboardAssetRefs(db, context, storyboardId, [...current, ref]);
}

/** 按 `(assetId, assetKind)` 摘掉一个引用；不存在时结果是原引用列表（等价于空操作）。 */
export function unlinkStoryboardAsset(
  db: RelationDb,
  context: OperationContext,
  storyboardId: string,
  ref: Ref,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
    .from(storyboardAssets)
    .where(
      and(
        eq(storyboardAssets.projectId, projectId),
        eq(storyboardAssets.storyboardId, storyboardId),
      ),
    )
    .orderBy(storyboardAssets.order)
    .all() as Ref[];
  return replaceStoryboardAssetRefs(
    db,
    context,
    storyboardId,
    current.filter((item) => item.assetId !== ref.assetId || item.assetKind !== ref.assetKind),
  );
}

/**
 * 批量写一个剧集的故事板行（生产计划投影之外的编辑路径）。
 *
 * 校验与写入委托给 `writeEpisodeStoryboardRows`，并且把结构化引用校验按事务句柄传进去；
 * 校验失败返回 `invalid_relation` 并附上第一条原因。`replace` 决定是整集替换还是追加。
 * Agent 候选在删旧内容前做整集规划检查；失败携带证据回模型修订。手工编辑仍只读返回警示。
 */
export function writeStoryboards(
  db: MuvkaDb,
  context: OperationContext,
  episode: { id: string; episode: number },
  rows: Record<string, unknown>[],
  replace: boolean,
  taskCenter?: TaskCenter,
  repair?: { sourceFingerprint: string },
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  let planFindings: StoryboardPlanFinding[] = [];
  const result = writeEpisodeStoryboardRows(
    db,
    projectId,
    episode,
    rows,
    {
      replace,
      snapshot: Boolean(repair),
      validateRows: (tx, candidateRows) => {
        if (repair) {
          if (replace) return "Repair cannot replace the episode storyboard set.";
          const conflict = validateStoryboardRepairRows(
            tx,
            projectId,
            episode.id,
            candidateRows,
            repair.sourceFingerprint,
          );
          if (conflict) return conflict;
        }
        const invalid = validateStructuredStoryboardRows(tx, projectId, candidateRows);
        if (invalid) return invalid;
        if (context.actor !== "agent") return null;
        planFindings = collectCandidateStoryboardPlanFindings(
          tx,
          projectId,
          episode.id,
          candidateRows,
          replace,
        );
        return planFindings.length > 0 ? "Storyboard plan needs revision before saving" : null;
      },
    },
    taskCenter,
  );
  if ("error" in result) {
    if (planFindings.length > 0)
      return domainFailure("invalid_input", result.error, {
        details: { planFindings, repairHints: storyboardPlanRepairHints(planFindings) },
      });
    return domainFailure("invalid_relation", result.error);
  }
  // D-319：写库后现算本集的规划警示随结果带出（只读、不落库、不阻断写入）。
  const { mentionIssues, ...written } = result;
  return domainSuccess(
    { ...written, planFindings: collectStoryboardPlanFindings(db, projectId, episode.id) },
    [projectChange("storyboards", { projectId, scriptEpisodeId: episode.id })],
    { details: mentionIssues ? { mentionIssues } : undefined },
  );
}

/** 编辑一个故事板的显式字段（提示词、台词、时长等）；故事板不在本项目时返回 `not_found`。 */
export function editStoryboard(
  db: MuvkaDb | DbTransaction,
  context: OperationContext,
  storyboardId: string,
  patch: StoryboardEditPatch,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const result = applyStoryboardEdit(db, projectId, storyboardId, patch);
  if ("error" in result) return domainFailure("not_found", result.error);
  return domainSuccess(
    result.storyboard,
    [projectChange("storyboards", { projectId, objectId: storyboardId })],
    { details: result.mentionIssues ? { mentionIssues: result.mentionIssues } : undefined },
  );
}

/**
 * 删除一批故事板：级联清理由 `deleteStoryboardRows`（`mediaMutations`）负责，它会取消相关
 * 任务并清理媒体。这里只做项目范围收窄与结果包装，返回删除条数。
 */
export function deleteStoryboards(
  db: MuvkaDb,
  context: OperationContext,
  ids: string[],
  taskCenter?: TaskCenter,
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  return domainSuccess({ count: deleteStoryboardRows(db, projectId, ids, taskCenter) }, [
    projectChange("storyboards", { projectId }),
  ]);
}

export interface RestorableStoryboardRow {
  id: string;
  episode: number;
  sceneNo: number;
  order: number;
  durationSec: number;
  trackId: string | null;
  visualPrompt: string;
  videoDesc: Record<string, unknown>;
  relatedAssetIds: string[];
  subtitle: string;
}

export interface RestorableStoryboardAssetRow {
  id: string;
  storyboardId: string;
  assetId: string;
  assetKind: string;
  order: number;
}

/**
 * 在调用方的事务里把剧集的故事板恢复成快照状态。生成路径与 worker 状态是刻意重置的 ——
 * 快照里本来就不带这些字段，恢复后需要重新生成。
 *
 * 顺序：先按 `storyboardId` 删掉该剧集现有故事板与它们的资产关联，再插入快照行与其关联行；
 * 快照 id 必须唯一且关联行都要挂在快照里的故事板上，否则 `invalid_relation`。
 */
export function restoreEpisodeStoryboards(
  db: RelationDb,
  context: OperationContext,
  episodeId: string,
  rows: RestorableStoryboardRow[],
  assetRows: RestorableStoryboardAssetRow[],
) {
  const projectId = projectIdFrom(context);
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const episode = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, episodeId)))
    .get();
  if (!episode) return domainFailure("not_found", "Episode not found");
  const ids = new Set(rows.map((row) => row.id));
  if (ids.size !== rows.length || assetRows.some((row) => !ids.has(row.storyboardId))) {
    return domainFailure("invalid_relation", "Snapshot storyboard relations are invalid");
  }

  const current = db
    .select({ id: storyboards.id })
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .all();
  const currentIds = current.map((row) => row.id);
  if (currentIds.length > 0) {
    db.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          inArray(storyboardAssets.storyboardId, currentIds),
        ),
      )
      .run();
    db.delete(storyboards)
      .where(and(eq(storyboards.projectId, projectId), inArray(storyboards.id, currentIds)))
      .run();
  }
  const timestamp = now();
  const issues: MentionIssues = { unresolved: [], ambiguous: [] };
  for (const original of rows) {
    // 历史快照里的名称 token 在恢复时规范为 id（快照本身 append-only，不改写）
    const texts = canonicalizeStoryboardTexts(
      db,
      projectId,
      original,
      new Set(
        assetRows.filter((ref) => ref.storyboardId === original.id).map((ref) => ref.assetId),
      ),
    );
    mergeMentionIssues(issues, texts.issues);
    const row = {
      ...original,
      visualPrompt: texts.visualPrompt as string,
      videoDesc: texts.videoDesc as Record<string, unknown>,
    };
    db.insert(storyboards)
      .values({
        ...row,
        projectId,
        scriptEpisodeId: episodeId,
        imagePath: null,
        needsImageGeneration: true,
        generationState: "idle",
        failureReason: null,
        retries: [],
        audioPath: null,
        audioState: "idle",
        audioError: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
  }
  for (const row of assetRows)
    db.insert(storyboardAssets)
      .values({ ...row, projectId })
      .run();
  return domainSuccess(
    { count: rows.length },
    [projectChange("storyboards", { projectId, scriptEpisodeId: episodeId })],
    { details: mentionIssueDetails(issues) },
  );
}
