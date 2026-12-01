/**
 * 分镜行的规范写入路径，两个界限分明的操作：
 *
 *  - {@link writeEpisodeStoryboardRows}：整集全量刷新，一次替掉该集的全部分镜行（按集删净再插），
 *    所以重新抽取出一张更短或重新编号的表时，不会留下上一轮「不重合槽位」的旧行。这正是按槽位
 *    upsert 的默认行为曾经造成的 bug：重新抽取后残留旧镜头。
 *  - {@link applyStoryboardEdit}：单行原地编辑，只落在当前集合内，绝不碰兄弟行。
 *
 * {@link shouldReplaceStoryboardSet} 把这个契约写成判定：不带 id 的批量行是全新的一张表（替换）；
 * 带 id 的行是定向 upsert（不整集删）。资产引用与目录解析的共用函数也放在这里，让所有调用方
 * 用同一套解析与校验。
 */

import { createHash } from "node:crypto";
import {
  type DbTransaction,
  type MuvkaDb,
  assets,
  derivedAssets,
  storyboardAssets,
  storyboards,
} from "@muvka/db";
import {
  type AssetMentionCatalogItem,
  type CameraMovement,
  type MotionRegion,
  type ShotSize,
  type SoundEffect,
  type StoryboardBlocking,
  StoryboardBlockingSchema,
  type VideoDesc,
  newId,
  normalizeStoryboardInput,
  now,
  resolveStoryboardAssetRefs,
  roundStoryboardDurationSec,
} from "@muvka/shared";
import type { TaskCenter } from "@muvka/tasks";
import { and, eq } from "drizzle-orm";
import { orderForStoryboardWrite } from "../storyboardVisualReferences";
import {
  type MentionIssues,
  assetMentionCatalog,
  canonicalizeMentionFields,
  mentionIssueDetails,
} from "./assetMentionCatalog";
import {
  checkEpisodeRevisionVersion,
  snapshotEpisodeBeforeMutation,
} from "./episodeRevisionSnapshot";
import { deleteStoryboardRows } from "./mediaMutations";
import { rememberLegacyDialogueSource } from "./storyboardDialogueAudio";
import { upsertStoryboardRowBySlot } from "./storyboardsMaintenance";
import { buildEpisodeTracks } from "./trackBuild";

/** 资产引用：`assetKind` 决定去 `assets` 还是 `derivedAssets` 找。 */
type AssetRef = { assetId: string; assetKind: "asset" | "derived_asset" };
/** 写入函数需要的查询表面；事务与根连接都能满足。 */
type StoryboardRelationDb = Pick<MuvkaDb, "select" | "insert" | "update" | "delete">;
/** 额外带 `transaction` 的形态；判过类型后走嵌套事务。 */
type TransactionalStoryboardRelationDb = StoryboardRelationDb & {
  transaction<T>(callback: (tx: StoryboardRelationDb) => T): T;
};

/**
 * 按「场景优先，其次角色，其余保持原序」排列挂接，前 2 位即界面与解析层认定的必需视觉参考。
 * 只排序不增删；目录里查不到的引用类型视为未知，排在场景与角色之后（校验由调用方另做）。
 */
export function orderStoryboardAssetRefs(
  refs: readonly AssetRef[],
  catalog: readonly AssetMentionCatalogItem[],
): AssetRef[] {
  const typeById = new Map(catalog.map((item) => [`${item.assetKind}:${item.assetId}`, item.type]));
  return orderForStoryboardWrite(
    refs.map((ref) => ({ ref, type: typeById.get(`${ref.assetKind}:${ref.assetId}`) ?? null })),
  ).map(({ ref }) => ref);
}

/**
 * 该行是否声明了资产引用——声明了说明调用方想重写关联行，没声明就保持既有链接。
 *
 * 兼容多种历史字段名（`assetRefs`/`assetIds`/`relatedAssetIds`/`associatedAssetsIds`/
 * `assets`）；另外提示词里带 `@[asset:` 也算声明。
 */
export function rowCarriesAssetRefs(row: Record<string, unknown>): boolean {
  if (
    row.assetRefs !== undefined ||
    row.assetIds !== undefined ||
    row.relatedAssetIds !== undefined ||
    row.associatedAssetsIds !== undefined ||
    row.assets !== undefined
  ) {
    return true;
  }
  return [row.visualPrompt, row.prompt, row.videoDesc].some(
    (value) => typeof value === "string" && value.includes("@[asset:"),
  );
}

/** 返回目录里不存在的引用（`assetKind:assetId` 形式）；空数组表示全部有效。 */
export function validateAssetRefs(refs: AssetRef[], catalog: AssetMentionCatalogItem[]): string[] {
  return refs
    .filter(
      (ref) =>
        !catalog.some((item) => item.assetId === ref.assetId && item.assetKind === ref.assetKind),
    )
    .map((ref) => `${ref.assetKind}:${ref.assetId}`);
}

/**
 * 整体替换一条分镜的有序资产引用：先删该分镜现有 join 行，再按数组下标写 `order`。
 * 在 {@link withStoryboardRelationTransaction} 里执行；同一 (分镜, 资产) 重复出现靠
 * `onConflictDoNothing` 兜底，不会因重复引用抛错。
 */
export function replaceStoryboardAssets(
  db: StoryboardRelationDb,
  projectId: string,
  storyboardId: string,
  refs: AssetRef[],
): void {
  withStoryboardRelationTransaction(db, (tx) => {
    tx.delete(storyboardAssets)
      .where(
        and(
          eq(storyboardAssets.projectId, projectId),
          eq(storyboardAssets.storyboardId, storyboardId),
        ),
      )
      .run();
    for (const [order, ref] of refs.entries()) {
      tx.insert(storyboardAssets)
        .values({
          id: newId("sba"),
          projectId,
          storyboardId,
          assetId: ref.assetId,
          assetKind: ref.assetKind,
          order,
        })
        .onConflictDoNothing()
        .run();
    }
  });
}

/**
 * 有 `transaction` 能力就开一个事务，否则直接用传入的连接。
 *
 * 批量分镜写入已经在一个 SQLite 事务里（传进来的是 tx），再嵌一层只多套一次 BEGIN，没有收益。
 */
function withStoryboardRelationTransaction<T>(
  db: StoryboardRelationDb,
  callback: (tx: StoryboardRelationDb) => T,
): T {
  if ("transaction" in db && typeof db.transaction === "function") {
    return (db as TransactionalStoryboardRelationDb).transaction(callback);
  }
  // 批量分镜写入已提供外层 SQLite 事务，这里直接复用同一个连接。
  return callback(db);
}

/**
 * 一批行写入是否整集替换：显式 `op === "replace"`，或全部行都不带 id——不带 id 的一批就是新
 * 写出的整张表，留着旧行绝不是本意。带 id 的行是定向编辑，不得清兄弟行。
 * 空数组不触发替换：没有行可写时不动既有数据。
 */
export function shouldReplaceStoryboardSet(op: string, rows: Record<string, unknown>[]): boolean {
  if (op === "replace") return true;
  return rows.length > 0 && rows.every((row) => typeof row.id !== "string");
}

/** 审批绑定已解析的目标与当前作者态；参数哈希由工具注册表另行绑定。 */
export function storyboardWriteApproval(
  projectId: string,
  scriptEpisodeId: string | null,
  authorState: unknown,
  required: boolean,
): { required: boolean; policyVersion: string; stateVersion: string } {
  const hash = createHash("sha256")
    .update(JSON.stringify({ projectId, scriptEpisodeId, authorState }))
    .digest("hex");
  const policyVersion = `storyboard-effects-v2:${hash}`;
  return { required, policyVersion, stateVersion: policyVersion };
}

/** 成功结果：`storyboardIds` 与入参行同序，供调用方继续建关联或回给前端。 */
export interface WriteEpisodeStoryboardRowsResult {
  ok: true;
  scriptEpisodeId: string;
  storyboardIds: string[];
  /** 规范化资产引用后仍无法确定 id 的名称 token；不阻断写入。 */
  mentionIssues?: MentionIssues;
}

/** 合并多处规范化的残留问题（跨来源去重）。 */
export function mergeMentionIssues(target: MentionIssues, extra: MentionIssues): void {
  for (const token of extra.unresolved)
    if (!target.unresolved.includes(token)) target.unresolved.push(token);
  for (const token of extra.ambiguous)
    if (!target.ambiguous.includes(token)) target.ambiguous.push(token);
}

/**
 * 分镜文本字段的写入边界规范化：`visualPrompt`、`prompt` 与 `videoDesc` 里的字符串值。
 * `preferredIds` 是该行已关联的资产，同名时优先落到它们身上；`videoDesc` 的非字符串值原样保留。
 */
export function canonicalizeStoryboardTexts(
  db: Pick<MuvkaDb, "select">,
  projectId: string,
  texts: { visualPrompt?: unknown; prompt?: unknown; videoDesc?: unknown },
  preferredIds: ReadonlySet<string>,
): {
  visualPrompt: unknown;
  prompt: unknown;
  videoDesc: unknown;
  issues: MentionIssues;
} {
  const desc =
    texts.videoDesc && typeof texts.videoDesc === "object" && !Array.isArray(texts.videoDesc)
      ? (texts.videoDesc as Record<string, unknown>)
      : undefined;
  const fields: Record<string, string | undefined> = {
    visualPrompt: typeof texts.visualPrompt === "string" ? texts.visualPrompt : undefined,
    prompt: typeof texts.prompt === "string" ? texts.prompt : undefined,
  };
  for (const [key, value] of Object.entries(desc ?? {})) {
    if (typeof value === "string") fields[`desc:${key}`] = value;
  }
  const result = canonicalizeMentionFields(db, projectId, fields, { preferredIds });
  const videoDesc = desc
    ? Object.fromEntries(
        Object.entries(desc).map(([key, value]) => [
          key,
          typeof value === "string" ? (result.fields[`desc:${key}`] ?? value) : value,
        ]),
      )
    : texts.videoDesc;
  return {
    visualPrompt: result.fields.visualPrompt ?? texts.visualPrompt,
    prompt: result.fields.prompt ?? texts.prompt,
    videoDesc,
    issues: result.issues,
  };
}

/** 用 JSON 文本比较两值；两侧都出自本模块的规范化输出，键序稳定，够用且省一次深比较。 */
function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * 判断这批行是否与库里现状完全一致：一致返回按入参顺序排列的行 id，否则返回 null。
 *
 * 用于「原样重写」的短路：内容相同就不打快照、不删行、不重写，避免每次自动保存都推进修订号。
 * 匹配方式：行带 id 按 id 找，否则按 (sceneNo, order) 找；行数、字段（含 `videoDesc`/`blocking`
 * 的 JSON 文本）任一不同即判为有变化。引用只在整集替换或该行声明了引用时参与比较。
 */
function samePreparedStoryboardSet(
  db: StoryboardRelationDb,
  projectId: string,
  episodeId: string,
  episodeNumber: number,
  preparedRows: {
    row: Record<string, unknown>;
    normalized: ReturnType<typeof normalizeStoryboardInput>;
    shouldReplaceRefs: boolean;
    refs: AssetRef[];
    blocking: StoryboardBlocking;
  }[],
  replacesWholeSet: boolean,
): string[] | null {
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episodeId)))
    .all();
  if (current.length !== preparedRows.length) return null;
  const ids: string[] = [];
  for (const prepared of preparedRows) {
    const row =
      (typeof prepared.row.id === "string"
        ? current.find((candidate) => candidate.id === prepared.row.id)
        : current.find(
            (candidate) =>
              candidate.sceneNo === prepared.normalized.sceneNo &&
              candidate.order === prepared.normalized.order,
          )) ?? null;
    if (
      !row ||
      row.episode !== episodeNumber ||
      row.sceneNo !== prepared.normalized.sceneNo ||
      row.order !== prepared.normalized.order ||
      row.durationSec !== prepared.normalized.durationSec ||
      row.trackId !== prepared.normalized.trackId ||
      row.visualPrompt !== prepared.normalized.visualPrompt ||
      !sameJson(row.videoDesc, prepared.normalized.videoDesc) ||
      !sameJson(row.blocking, prepared.blocking) ||
      row.subtitle !== prepared.normalized.subtitle
    ) {
      return null;
    }
    if (replacesWholeSet || prepared.shouldReplaceRefs) {
      const currentRefs = db
        .select({ assetId: storyboardAssets.assetId, assetKind: storyboardAssets.assetKind })
        .from(storyboardAssets)
        .where(
          and(eq(storyboardAssets.projectId, projectId), eq(storyboardAssets.storyboardId, row.id)),
        )
        .orderBy(storyboardAssets.order)
        .all();
      if (!sameJson(currentRefs, prepared.refs)) return null;
    }
    ids.push(row.id);
  }
  return ids;
}

/**
 * 写一集的分镜行；`replace` 时先清掉该集现有行及其资产链接、轨道关联与媒体候选，保证没有上一轮
 * 抽取的残留。
 *
 * 顺序（事务内）：
 *   1. 事务外先整体规范化并校验引用；有非法引用直接返回 `error`，绝不因可恢复的输入错误级联删掉
 *      整集可用的分镜与轨道（20260716 回归）；
 *   2. 事务内跑调用方的 `validateRows`，失败同样不写；
 *   3. `replace` 时先比对内容是否完全相同，相同就只做一次版本检查并原样返回；有变化才打
 *      `bulk_edit` 快照（用 `expectedVersion` 做 CAS）；
 *   4. 删旧行 → 逐行按槽位 upsert → 需要时重写引用 → {@link buildEpisodeTracks} 投影视频轨。
 *
 * 失败语义：返回 `{ error }` 而不是抛异常；`expectedVersion` 不一致时返回冲突消息。
 * 返回的 `storyboardIds` 与入参行同序。
 */
export function writeEpisodeStoryboardRows(
  db: MuvkaDb,
  projectId: string,
  episode: { id: string; episode: number },
  rows: Record<string, unknown>[],
  opts: {
    replace: boolean;
    /** 已有分镜修订保留旧ID，但同样需要事务内的可恢复快照。 */
    snapshot?: boolean;
    expectedVersion?: number;
    validateRows?: (
      db: StoryboardRelationDb,
      rows: readonly Record<string, unknown>[],
    ) => string | null;
  },
  taskCenter?: TaskCenter,
): WriteEpisodeStoryboardRowsResult | { error: string } {
  const timestamp = now();
  const catalog = assetMentionCatalog(db, projectId);
  const preparedRows: {
    row: Record<string, unknown>;
    normalized: ReturnType<typeof normalizeStoryboardInput>;
    shouldReplaceRefs: boolean;
    refs: AssetRef[];
    blocking: StoryboardBlocking;
  }[] = [];

  // 在动既有行之前先把整批校验与规范化做完：资产引用写错是可恢复的输入错误，
  // 不能因此级联删掉该集可用的分镜与轨道。
  const mentionIssues: MentionIssues = { unresolved: [], ambiguous: [] };
  for (const [i, original] of rows.entries()) {
    // 先把文本里的名称 token 落成 id，再解析引用：解析只认 id。
    // 同名时优先落到该行结构化字段（assetRefs 等）已声明的资产上。
    const declared = resolveStoryboardAssetRefs(
      { ...original, visualPrompt: undefined, prompt: undefined, videoDesc: undefined },
      catalog,
    );
    const texts = canonicalizeStoryboardTexts(
      db,
      projectId,
      original,
      new Set(declared.refs.map((ref) => ref.assetId)),
    );
    mergeMentionIssues(mentionIssues, texts.issues);
    const row: Record<string, unknown> = {
      ...original,
      ...(original.visualPrompt === undefined ? {} : { visualPrompt: texts.visualPrompt }),
      ...(original.prompt === undefined ? {} : { prompt: texts.prompt }),
      ...(original.videoDesc === undefined ? {} : { videoDesc: texts.videoDesc }),
    };
    const normalized = normalizeStoryboardInput(row, i);
    const shouldReplaceRefs = rowCarriesAssetRefs(row);
    const resolved = shouldReplaceRefs
      ? resolveStoryboardAssetRefs(row, catalog)
      : { refs: [], unresolved: [] };
    const refs = orderStoryboardAssetRefs(
      resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind })),
      catalog,
    );
    const blocking = StoryboardBlockingSchema.safeParse(row.blocking ?? {});
    if (!blocking.success) return { error: "Invalid storyboard blocking" };
    const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
    if (invalid.length > 0) {
      return { error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}` };
    }
    preparedRows.push({ row, normalized, shouldReplaceRefs, refs, blocking: blocking.data });
  }

  return db.transaction((tx) => {
    const rowValidationError = opts.validateRows?.(
      tx,
      preparedRows.map((prepared) => prepared.row),
    );
    if (rowValidationError) return { error: rowValidationError };
    // 先试「内容完全没变」短路：没变化就不推进修订号。
    if (opts.replace) {
      const unchangedIds = samePreparedStoryboardSet(
        tx,
        projectId,
        episode.id,
        episode.episode,
        preparedRows,
        opts.replace,
      );
      // 无变化也要校验版本：客户端拿旧版本号时同样返回冲突。
      if (unchangedIds) {
        const checked = checkEpisodeRevisionVersion(
          tx,
          projectId,
          episode.id,
          opts.expectedVersion,
        );
        if (!checked.ok) return { error: checked.message };
        return {
          ok: true,
          scriptEpisodeId: episode.id,
          storyboardIds: unchangedIds,
          ...(mentionIssueDetails(mentionIssues) ? { mentionIssues } : {}),
        };
      }
    }
    if (opts.replace || opts.snapshot) {
      // 有变化才打 bulk_edit 快照；快照与下面的删改同事务，失败一起回滚。
      const revision = snapshotEpisodeBeforeMutation(tx, projectId, episode.id, {
        reason: "bulk_edit",
        expectedVersion: opts.expectedVersion,
      });
      if (!revision.ok) return { error: revision.message };
    }
    // 重量级路径：删旧行（连带其资产链接、轨道关联与媒体候选）后重建。
    if (opts.replace) {
      const existing = tx
        .select({ id: storyboards.id })
        .from(storyboards)
        .where(
          and(eq(storyboards.projectId, projectId), eq(storyboards.scriptEpisodeId, episode.id)),
        )
        .all()
        .map((row) => row.id);
      deleteStoryboardRows(tx, projectId, existing, taskCenter);
    }

    const storyboardIds: string[] = [];
    for (const { row, normalized, shouldReplaceRefs, refs, blocking } of preparedRows) {
      const { id } = upsertStoryboardRowBySlot(tx, {
        id: typeof row.id === "string" ? row.id : undefined,
        projectId,
        scriptEpisodeId: episode.id,
        episode: episode.episode,
        sceneNo: normalized.sceneNo,
        order: normalized.order,
        durationSec: normalized.durationSec,
        trackId: normalized.trackId,
        visualPrompt: normalized.visualPrompt,
        videoDesc: normalized.videoDesc,
        blocking,
        relatedAssetIds: shouldReplaceRefs ? refs.map((r) => r.assetId) : undefined,
        subtitle: normalized.subtitle,
        timestamp,
      });
      // 只有声明了引用的行才动链接；没声明的行保留既有链接。
      if (shouldReplaceRefs) replaceStoryboardAssets(tx, projectId, id, refs);
      storyboardIds.push(id);
    }
    // 分镜是视频轨的事实来源（一镜一轨）。这里主动投影，镜头一落地轨道就就绪，
    // 不需要人工点「建轨道」。幂等：整集替换时旧轨已在上面的删除里清掉，重跑只补新增镜头。
    buildEpisodeTracks(tx, projectId, episode.id);
    return {
      ok: true,
      scriptEpisodeId: episode.id,
      storyboardIds,
      ...(mentionIssueDetails(mentionIssues) ? { mentionIssues } : {}),
    };
  });
}

/** {@link applyStoryboardEdit} 接受的补丁——每个字段可选，未传的字段保持原值。 */
export interface StoryboardEditPatch {
  visualPrompt?: string;
  /** 视频运动描述，写进 `videoDesc.visual`。 */
  videoDescription?: string;
  /** 分镜时长，单位秒。 */
  durationSec?: number;
  sceneNo?: number;
  order?: number;
  subtitle?: string;
  /** 旧的视频轨指针列；传 `null` 解绑，`undefined` 不改。 */
  trackId?: string | null;
  shotSize?: ShotSize;
  cameraMovement?: CameraMovement;
  /** 运镜强度档位，只认 low/medium/high。 */
  cameraIntensity?: "low" | "medium" | "high";
  /** 运动区域：最多 5 个，三个方向分量必须能被 50 整除（与 MotionRegionSchema 同域）。 */
  motionRegions?: MotionRegion[];
  scene?: string;
  characterAction?: string;
  emotion?: string;
  soundEffects?: SoundEffect[];
  dialogue?: VideoDesc["dialogue"];
  /** 给了就整体重写该行的有序资产链接为这些 id。 */
  associatedAssetsIds?: string[];
  /** 原始输入，按 `StoryboardBlockingSchema` 校验；校验失败返回 `invalid_blocking` 且不落库。 */
  blocking?: unknown;
}

/**
 * 原地编辑一行分镜：把 `videoDesc` 的子字段合并进现有 JSON（未知键保留），需要时重写资产链接，
 * 不碰其他行——这是「在当前集合内改单行」的路径，与全量刷新相对。
 *
 * 校验失败返回 `{ error }`：未知 id（`Storyboard not found`）、非法运镜强度、非法运动区域、
 * 非法 blocking（`invalid_blocking`）、非法资产引用。校验失败时不写任何列（blocking 非法时已存的
 * 布局原样保留，不会被清空）。
 * 副作用：改 `storyboards` 行；传了 `associatedAssetsIds` 时重写该行链接并同步 `relatedAssetIds`；
 * 传了 `visualPrompt` 时把 `promptStatus` 重置为 `unauthored`。
 */
export function applyStoryboardEdit(
  db: MuvkaDb | DbTransaction,
  projectId: string,
  storyboardId: string,
  rawPatch: StoryboardEditPatch,
):
  | { ok: true; storyboard: typeof storyboards.$inferSelect; mentionIssues?: MentionIssues }
  | { error: string } {
  const current = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  if (!current) return { error: "Storyboard not found" };

  // 写入边界：补丁里的文本字段先把名称 token 落成 id；同名时优先落到该行关联的资产上
  const mention = canonicalizeMentionFields(
    db,
    projectId,
    {
      visualPrompt: rawPatch.visualPrompt,
      videoDescription: rawPatch.videoDescription,
      scene: rawPatch.scene,
      characterAction: rawPatch.characterAction,
      emotion: rawPatch.emotion,
    },
    { preferredIds: new Set(rawPatch.associatedAssetsIds ?? current.relatedAssetIds) },
  );
  const patch: StoryboardEditPatch = {
    ...rawPatch,
    ...(rawPatch.visualPrompt === undefined
      ? {}
      : { visualPrompt: mention.fields.visualPrompt ?? "" }),
    ...(rawPatch.videoDescription === undefined
      ? {}
      : { videoDescription: mention.fields.videoDescription ?? "" }),
    ...(rawPatch.scene === undefined ? {} : { scene: mention.fields.scene ?? "" }),
    ...(rawPatch.characterAction === undefined
      ? {}
      : { characterAction: mention.fields.characterAction ?? "" }),
    ...(rawPatch.emotion === undefined ? {} : { emotion: mention.fields.emotion ?? "" }),
  };

  // 在既有 videoDesc 上合并：没提到的子字段与未来的未知键都保留。
  const videoDesc: Record<string, unknown> = { ...(current.videoDesc as Record<string, unknown>) };
  if (patch.videoDescription !== undefined) videoDesc.visual = patch.videoDescription;
  if (patch.shotSize !== undefined) videoDesc.shotSize = patch.shotSize;
  if (patch.cameraMovement !== undefined) videoDesc.cameraMovement = patch.cameraMovement;
  // 强度只认三档，非法值直接拒绝，不静默降级。
  if (
    patch.cameraIntensity !== undefined &&
    !["low", "medium", "high"].includes(patch.cameraIntensity)
  )
    return { error: "Invalid camera intensity" };
  // 运动区域上限 5 个、三个分量按 50 的步长对齐：这是 MotionRegionSchema 的取值域，
  // 越界值在这里拒绝，而不是取整后交给下游。
  if (
    patch.motionRegions !== undefined &&
    (patch.motionRegions.length > 5 ||
      patch.motionRegions.some(
        (region) =>
          region.horizontal % 50 !== 0 || region.vertical % 50 !== 0 || region.proximity % 50 !== 0,
      ))
  )
    return { error: "Invalid motion regions" };
  if (patch.cameraIntensity !== undefined) videoDesc.cameraIntensity = patch.cameraIntensity;
  if (patch.motionRegions !== undefined) videoDesc.motionRegions = patch.motionRegions;
  if (patch.scene !== undefined) videoDesc.scene = patch.scene;
  if (patch.characterAction !== undefined) videoDesc.characterAction = patch.characterAction;
  if (patch.emotion !== undefined) videoDesc.emotion = patch.emotion;
  if (patch.soundEffects !== undefined) videoDesc.soundEffects = patch.soundEffects;
  if (patch.dialogue !== undefined) videoDesc.dialogue = patch.dialogue;

  let blockingUpdate: { blocking: ReturnType<typeof StoryboardBlockingSchema.parse> } | undefined;
  // blocking 是整体替换语义：空对象合法（等于清空布局），形状不对才拒绝。
  if (patch.blocking !== undefined) {
    const parsedBlocking = StoryboardBlockingSchema.safeParse(patch.blocking);
    if (!parsedBlocking.success) return { error: "invalid_blocking" };
    blockingUpdate = { blocking: parsedBlocking.data };
  }

  let relatedAssetIds = current.relatedAssetIds;
  // 给了关联 id 就整体重写链接表，并同步行上的 relatedAssetIds 冗余列。
  let replacementRefs: AssetRef[] | undefined;
  if (patch.associatedAssetsIds !== undefined) {
    const catalog = assetMentionCatalog(db, projectId);
    const resolved = resolveStoryboardAssetRefs(
      { associatedAssetsIds: patch.associatedAssetsIds },
      catalog,
    );
    const refs = orderStoryboardAssetRefs(
      resolved.refs.map(({ assetId, assetKind }) => ({ assetId, assetKind })),
      catalog,
    );
    const invalid = [...resolved.unresolved, ...validateAssetRefs(refs, catalog)];
    if (invalid.length > 0) {
      return { error: `Invalid storyboard asset reference(s): ${invalid.join(", ")}` };
    }
    replacementRefs = refs;
    relatedAssetIds = refs.map((r) => r.assetId);
  }

  // 链接 join 行与行上的反范式投影必须同事务写入：join 行是真相、删完必须重建投影，
  // 中途崩溃不能留下 join 行与 relatedAssetIds/videoDesc 各说各话的半态。
  db.transaction((tx) => {
    if (replacementRefs) replaceStoryboardAssets(tx, projectId, storyboardId, replacementRefs);
    if (patch.dialogue !== undefined)
      rememberLegacyDialogueSource(tx, projectId, current, videoDesc);
    tx.update(storyboards)
      .set({
        // 这是手动/agent 编辑路径，不是标准创作服务（后者经 promptGeneration 的写提示词入口），
        // 所以只要文本变了就把 promptStatus 重置为未创作，避免陈旧的「已创作」标记存活在
        // 非流水线写入的结果上。
        ...(patch.visualPrompt !== undefined
          ? { visualPrompt: patch.visualPrompt, promptStatus: "unauthored" }
          : {}),
        ...(patch.durationSec !== undefined
          ? { durationSec: roundStoryboardDurationSec(patch.durationSec) }
          : {}),
        ...(patch.sceneNo !== undefined ? { sceneNo: patch.sceneNo } : {}),
        ...(patch.order !== undefined ? { order: patch.order } : {}),
        ...(patch.subtitle !== undefined ? { subtitle: patch.subtitle } : {}),
        ...(patch.trackId !== undefined ? { trackId: patch.trackId } : {}),
        ...(blockingUpdate ?? {}),
        videoDesc,
        relatedAssetIds,
        updatedAt: now(),
      })
      .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
      .run();
  });

  const updated = db
    .select()
    .from(storyboards)
    .where(and(eq(storyboards.id, storyboardId), eq(storyboards.projectId, projectId)))
    .get();
  // 读回更新后的行给调用方；行被并发删掉时按未找到返回。
  if (!updated) return { error: "Storyboard not found" };
  return {
    ok: true,
    storyboard: updated,
    ...(mentionIssueDetails(mention.issues) ? { mentionIssues: mention.issues } : {}),
  };
}
