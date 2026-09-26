/**
 * 剧集文档（`scriptEpisodes`）的命令口与连续性默认值：投影建行、状态更新、删除、配方提交、
 * 连续性策略升级。
 *
 * 数据通道：生产计划投影 / `clip-plan` 提交路由 / `workers` → 本模块 → `scriptEpisodes`、
 * `episodeProductionWorkspaces`、`scriptEpisodeAssets`；连续性设置由生成侧准入与审计消费。
 * 边界：剧集正文的版本快照不在这里（`episodeRevisionCommands` 与 `episodeRevisionSnapshot`
 * 负责）；本模块只管「新建时按场景取默认值」与「显式升级」，运行期判定交给
 * `continuityAudit` 与 `continuityAdmission`。
 * 幂等：连续性升级未确认或本来就无需变更时返回 `reused` 且不写行；重复提交同一配方行直接
 * 返回已有剧集。
 * 并发：升级用 `version` 列加 `context.expectedVersion` 做 CAS，冲突返回 `version_conflict`
 * （`retryable`）；删除剧集先按项目收窄 id，再在一个事务里清关联行。
 * 隔离：所有查询都带 `projectId`，别的项目的剧集按不存在处理。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：本文件是
 * `scriptEpisodes`、`episodeProductionWorkspaces`、`scriptEpisodeAssets` 的写 owner 之一
 * （删除剧集时还会解绑 `storyboards` 与 `videoTracks`），注释里不得出现调用形态的表写入。
 */

import {
  type MarkArtLandDb,
  assets,
  derivedAssets,
  episodeProductionWorkspaces,
  projects,
  scriptEpisodeAssets,
  scriptEpisodes,
  scriptWorkspaces,
  storyboards,
  videoTracks,
} from "@markartland/db";
import {
  ClipBriefSchema,
  type ContinuityAuditItem,
  type ContinuityAuditStatus,
  type ContinuityEnforcement,
  ContinuityEnforcement as ContinuityEnforcementSchema,
  type ContinuityPolicy,
  ContinuityPolicy as ContinuityPolicySchema,
  newId,
  now,
  projectChange,
} from "@markartland/shared";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { auditEpisodeContinuity } from "../continuityAudit";
import {
  type DomainResult,
  type OperationContext,
  domainFailure,
  domainSuccess,
} from "./contracts";

/** 漫剧项目在 `projects.projectType` 里存的场景 id。 */
export const COMIC_DRAMA_SCENARIO_ID = "comic_drama";

/**
 * D-016 之前的创建默认值。历史两条创建路径写的都是这一对（schema 默认值与生产计划投影），
 * 因此无法和「调用方没做决定」区分开；D-016 只对新漫剧剧集升级，其他场景保持原样。
 */
export const LEGACY_EPISODE_CONTINUITY = {
  policy: "manual",
  enforcement: "off",
} satisfies EpisodeContinuitySetting;

/** D-016 给新建漫剧剧集的默认值：`warn` 下阻断项要用户确认才放行，确认即可继续。 */
export const COMIC_DRAMA_EPISODE_CONTINUITY = {
  policy: "manual",
  enforcement: "warn",
} satisfies EpisodeContinuitySetting;

/** 剧集的连续性设置；两个值都来自 `packages/shared` 的取值域。 */
export interface EpisodeContinuitySetting {
  policy: ContinuityPolicy;
  enforcement: ContinuityEnforcement;
}

export interface EpisodeContinuityDefaults extends EpisodeContinuitySetting {
  /** 原始 `projects.projectType`；项目行不存在时为 null。 */
  scenario: string | null;
  /** 项目是否跑漫剧场景，决定用哪套默认值。 */
  comicDrama: boolean;
}

/** 执行强度的偏序：升级只允许变强，不允许变弱。 */
const ENFORCEMENT_STRENGTH: Record<ContinuityEnforcement, number> = {
  off: 0,
  warn: 1,
  block_deterministic: 2,
};

/**
 * 场景 id 以注册表里的 `comic_drama` 为准，不靠猜。分隔符与大小写变体一并折叠，
 * 手写的 `comic-drama` 不能绕过 D-016 默认值。
 */
export function isComicDramaScenario(projectType: string | null | undefined): boolean {
  if (typeof projectType !== "string") return false;
  return (
    projectType
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_") === COMIC_DRAMA_SCENARIO_ID
  );
}

/**
 * 按所属项目的场景解析新剧集的连续性默认值。项目不存在或场景不认识时用旧默认值，
 * 保证「读一下项目」不会顺手升级历史项目。
 */
export function resolveEpisodeContinuityDefaults(
  db: Pick<MarkArtLandDb, "select">,
  projectId: string,
): EpisodeContinuityDefaults {
  const id = projectId?.trim();
  const project = id
    ? db
        .select({ projectType: projects.projectType })
        .from(projects)
        .where(eq(projects.id, id))
        .get()
    : undefined;
  const scenario = project?.projectType ?? null;
  const comicDrama = isComicDramaScenario(scenario);
  return comicDrama
    ? { scenario, comicDrama, ...COMIC_DRAMA_EPISODE_CONTINUITY }
    : { scenario, comicDrama, ...LEGACY_EPISODE_CONTINUITY };
}

/** 创建请求里带过来的连续性字段；取自请求体，可能是任意串。 */
export interface RequestedEpisodeContinuity {
  continuityPolicy?: string | null;
  continuityEnforcement?: string | null;
}

/**
 * 把场景默认值套到创建请求上。只有调用方给出的是合法且非旧默认值的选项时（如
 * `block_deterministic`、`inherit_previous_output`）才保留原值；未给与恰好等于旧默认值的
 * 字段都取场景默认值 —— 这正是漫剧剧集默认成 `warn` 的原因。
 * 只用于组装插入值，不会回写任何既有行。
 */
export function applyEpisodeContinuityDefaults(
  requested: RequestedEpisodeContinuity,
  defaults: Pick<EpisodeContinuityDefaults, "policy" | "enforcement">,
): EpisodeContinuitySetting {
  const requestedPolicy = ContinuityPolicySchema.safeParse(requested.continuityPolicy);
  const requestedEnforcement = ContinuityEnforcementSchema.safeParse(
    requested.continuityEnforcement,
  );
  return {
    policy:
      requestedPolicy.success && requestedPolicy.data !== LEGACY_EPISODE_CONTINUITY.policy
        ? requestedPolicy.data
        : defaults.policy,
    enforcement:
      requestedEnforcement.success &&
      requestedEnforcement.data !== LEGACY_EPISODE_CONTINUITY.enforcement
        ? requestedEnforcement.data
        : defaults.enforcement,
  };
}

/**
 * 投影专用建行：只插入剧集聚合行。外层事务与版本策略由调用方负责（生产计划投影要求一次
 * 修订内保住所有行）。连续性设置按所属项目的场景取默认值（D-016）。
 */
export function createProjectedScriptEpisode(
  db: Pick<MarkArtLandDb, "select" | "insert">,
  input: typeof scriptEpisodes.$inferInsert,
) {
  const continuity = applyEpisodeContinuityDefaults(
    input,
    resolveEpisodeContinuityDefaults(db, input.projectId),
  );
  db.insert(scriptEpisodes)
    .values({
      ...input,
      continuityPolicy: continuity.policy,
      continuityEnforcement: continuity.enforcement,
    })
    .run();
  return db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, input.projectId), eq(scriptEpisodes.id, input.id)))
    .get();
}

/**
 * 在既有的工作区 owner 里保住「计划 → 投影」的确定性索引。
 *
 * 只写 `structured.productionPlans[planId]` 这一格，内容没变就返回 `changed: false` 不写库；
 * 写的时候带 `version` 条件做 CAS，并把 `version` 加一（CAS 落空时不报错，仍返回
 * `changed: true`）。这是元数据：计划补丁删掉一个片段时，已生成的媒体与候选行保持不动。
 */
export function saveProductionProjectionIndex(
  db: Pick<MarkArtLandDb, "select" | "insert" | "update">,
  input: {
    projectId: string;
    scriptEpisodeId: string;
    planId: string;
    indexValue: Record<string, unknown>;
    updatedAt: number;
  },
) {
  const current = db
    .select()
    .from(episodeProductionWorkspaces)
    .where(
      and(
        eq(episodeProductionWorkspaces.projectId, input.projectId),
        eq(episodeProductionWorkspaces.kind, "video_tracks"),
      ),
    )
    .get();
  const structured = current?.structured ?? {};
  const oldPlans = structured.productionPlans;
  const productionPlans =
    oldPlans && typeof oldPlans === "object" && !Array.isArray(oldPlans)
      ? { ...(oldPlans as Record<string, unknown>), [input.planId]: input.indexValue }
      : { [input.planId]: input.indexValue };
  if (current) {
    const previousValue =
      oldPlans && typeof oldPlans === "object" && !Array.isArray(oldPlans)
        ? (oldPlans as Record<string, unknown>)[input.planId]
        : undefined;
    if (JSON.stringify(previousValue) === JSON.stringify(input.indexValue)) {
      return { id: current.id, changed: false };
    }
    db.update(episodeProductionWorkspaces)
      .set({
        structured: { ...structured, productionPlans },
        version: current.version + 1,
        updatedAt: input.updatedAt,
      })
      .where(
        and(
          eq(episodeProductionWorkspaces.id, current.id),
          eq(episodeProductionWorkspaces.version, current.version),
        ),
      )
      .run();
    return { id: current.id, changed: true };
  }
  const id = newId("epw");
  db.insert(episodeProductionWorkspaces)
    .values({
      id,
      projectId: input.projectId,
      scriptEpisodeId: input.scriptEpisodeId,
      kind: "video_tracks",
      content: "",
      structured: { productionPlans },
      version: 1,
      updatedAt: input.updatedAt,
    })
    .run();
  return { id, changed: true };
}

/**
 * 更新抽取状态（`extractState` / `errorReason`）。范围限定在 `context.projectId` 内，
 * 查不到就是 `not_found`；成功后返回更新后的行并附 `script_episodes` 项目变更。
 */
export function updateScriptEpisodeState(
  db: MarkArtLandDb,
  context: OperationContext,
  id: string,
  patch: { extractState: string; errorReason?: string | null },
) {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const current = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, id)))
    .get();
  if (!current) return domainFailure("not_found", "Script episode not found");
  db.update(scriptEpisodes).set(patch).where(eq(scriptEpisodes.id, id)).run();
  const value = db.select().from(scriptEpisodes).where(eq(scriptEpisodes.id, id)).get();
  if (!value) return domainFailure("operation_failed", "Script episode disappeared after update");
  return domainSuccess(value, [projectChange("script_episodes", { projectId, objectId: id })]);
}

/**
 * 删除一批剧集，并在同一个事务里清掉它们的关系行。
 *
 * 只删属于 `context.projectId` 的 id（先查一次交集，别的项目的 id 直接忽略）；入参去重、
 * 空数组返回 `count: 0`。事务内顺序固定：先删剧集生产工作区与剧集-资产关联，再把引用这些
 * 剧集的 `storyboards` 与 `videoTracks` 的 `scriptEpisodeId` 置 null，最后删剧集行 ——
 * 反向顺序会留下指向已删剧集的悬空引用。
 * 已生成的媒体与候选行不动，只解绑。
 */
export function deleteScriptEpisodes(
  db: MarkArtLandDb,
  context: OperationContext,
  ids: string[],
): DomainResult<{ count: number; deletedIds: string[] }> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  if (uniqueIds.length === 0) return domainSuccess({ count: 0, deletedIds: [] });
  const deletedIds = db
    .select({ id: scriptEpisodes.id })
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, uniqueIds)))
    .all()
    .map((row) => row.id);
  if (deletedIds.length === 0) return domainSuccess({ count: 0, deletedIds: [] });

  db.transaction((tx) => {
    tx.delete(episodeProductionWorkspaces)
      .where(
        and(
          eq(episodeProductionWorkspaces.projectId, projectId),
          inArray(episodeProductionWorkspaces.scriptEpisodeId, deletedIds),
        ),
      )
      .run();
    tx.delete(scriptEpisodeAssets)
      .where(
        and(
          eq(scriptEpisodeAssets.projectId, projectId),
          inArray(scriptEpisodeAssets.scriptEpisodeId, deletedIds),
        ),
      )
      .run();
    tx.update(storyboards)
      .set({ scriptEpisodeId: null })
      .where(
        and(eq(storyboards.projectId, projectId), inArray(storyboards.scriptEpisodeId, deletedIds)),
      )
      .run();
    tx.update(videoTracks)
      .set({ scriptEpisodeId: null })
      .where(
        and(eq(videoTracks.projectId, projectId), inArray(videoTracks.scriptEpisodeId, deletedIds)),
      )
      .run();
    tx.delete(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), inArray(scriptEpisodes.id, deletedIds)))
      .run();
  });

  return domainSuccess({ count: deletedIds.length, deletedIds }, [
    projectChange("script_episodes", { projectId }),
  ]);
}

/**
 * 一次提交的结果；失败分支各自带证据：`not_found` 说明配方行不存在或坏了，
 * `missing_assets` 列出已不在项目里的资产 id。
 */
export type ClipPlanCommitResult =
  | { ok: false; error: "not_found"; message: string }
  | { ok: false; error: "missing_assets"; ids: string[] }
  | { ok: true; reused: boolean; episodeId: string; episode: number };

/**
 * 把一个配方行原子地快照成剧集，并在工作区里把该行标成已提交。
 *
 * 幂等：配方行上已经有 `scriptEpisodeId` 且剧集还在时直接返回它（`reused: true`），
 * 不新建剧集、不改工作区。
 * 前置：配方行必须属于本项目的 `clip_plan` 工作区，且能通过 `ClipBriefSchema`；行内引用的
 * 所有资产（基础资产与衍生资产）都必须在项目里，缺一个就整体失败（`missing_assets`）。
 * 顺序：事务内先建剧集行，再按基础/衍生分别写剧集-资产关联行（重复关联静默跳过），最后用
 * 工作区的 `version` 做 CAS 写回新行数组。CAS 落空（`changes` 为 0）不会被检查，仍按成功返回。
 * 连续性设置取项目场景的默认值，新剧集版本从 0 起。
 */
export function commitClipPlanRow(
  db: MarkArtLandDb,
  projectId: string,
  rowId: string,
  batchId?: string,
): ClipPlanCommitResult {
  const workspace = db
    .select()
    .from(scriptWorkspaces)
    .where(and(eq(scriptWorkspaces.projectId, projectId), eq(scriptWorkspaces.kind, "clip_plan")))
    .get();
  if (!workspace) return { ok: false, error: "not_found", message: "Clip plan not found" };

  const rows = Array.isArray(workspace.structured?.rows) ? workspace.structured.rows : [];
  const rowIndex = rows.findIndex(
    (candidate) =>
      candidate && typeof candidate === "object" && (candidate as { id?: unknown }).id === rowId,
  );
  if (rowIndex < 0) return { ok: false, error: "not_found", message: "Clip recipe not found" };
  const parsed = ClipBriefSchema.safeParse(rows[rowIndex]);
  if (!parsed.success) return { ok: false, error: "not_found", message: "Clip recipe is invalid" };
  const row = parsed.data;

  if (row.scriptEpisodeId) {
    const committedEpisode = db
      .select({ id: scriptEpisodes.id, episode: scriptEpisodes.episode })
      .from(scriptEpisodes)
      .where(
        and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, row.scriptEpisodeId)),
      )
      .get();
    if (committedEpisode) {
      return {
        ok: true,
        reused: true,
        episodeId: committedEpisode.id,
        episode: committedEpisode.episode,
      };
    }
  }

  const referencedIds = [...new Set([...row.castAssetIds, ...row.sceneAssetIds])];
  const baseIds =
    referencedIds.length > 0
      ? db
          .select({ id: assets.id })
          .from(assets)
          .where(and(eq(assets.projectId, projectId), inArray(assets.id, referencedIds)))
          .all()
          .map((asset) => asset.id)
      : [];
  const derivedIds =
    referencedIds.length > 0
      ? db
          .select({ id: derivedAssets.id })
          .from(derivedAssets)
          .where(
            and(eq(derivedAssets.projectId, projectId), inArray(derivedAssets.id, referencedIds)),
          )
          .all()
          .map((asset) => asset.id)
      : [];
  const foundIds = new Set([...baseIds, ...derivedIds]);
  const missingIds = referencedIds.filter((id) => !foundIds.has(id));
  if (missingIds.length > 0) return { ok: false, error: "missing_assets", ids: missingIds };

  const episodes = db
    .select({ episode: scriptEpisodes.episode })
    .from(scriptEpisodes)
    .where(eq(scriptEpisodes.projectId, projectId))
    .all();
  const episodeNumber =
    episodes.length === 0 ? 1 : Math.max(...episodes.map((episode) => episode.episode)) + 1;
  const episodeId = newId("sep");
  const committedRow = {
    ...row,
    status: "committed" as const,
    scriptEpisodeId: episodeId,
    ...(batchId?.trim() ? { batchId: batchId.trim() } : {}),
  };
  const nextRows = rows.map((candidate, index) => (index === rowIndex ? committedRow : candidate));
  const timestamp = now();
  const continuity = applyEpisodeContinuityDefaults(
    {},
    resolveEpisodeContinuityDefaults(db, projectId),
  );

  db.transaction((tx) => {
    tx.insert(scriptEpisodes)
      .values({
        id: episodeId,
        projectId,
        episode: episodeNumber,
        name: row.title,
        content: "",
        structured: { clipBrief: committedRow },
        extractState: "idle",
        errorReason: null,
        continuityPolicy: continuity.policy,
        continuityEnforcement: continuity.enforcement,
        version: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .run();
    for (const assetId of baseIds) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId: episodeId,
          assetId,
          assetKind: "asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
    for (const assetId of derivedIds) {
      tx.insert(scriptEpisodeAssets)
        .values({
          id: newId("sea"),
          projectId,
          scriptEpisodeId: episodeId,
          assetId,
          assetKind: "derived_asset",
          createdAt: timestamp,
        })
        .onConflictDoNothing()
        .run();
    }
    tx.update(scriptWorkspaces)
      .set({
        structured: { ...workspace.structured, rows: nextRows },
        version: workspace.version + 1,
        updatedAt: timestamp,
      })
      .where(
        and(eq(scriptWorkspaces.id, workspace.id), eq(scriptWorkspaces.version, workspace.version)),
      )
      .run();
  });

  return { ok: true, reused: false, episodeId, episode: episodeNumber };
}

/** 升级预览里保留的非通过项上限；超出只截断列表，计数始终是完整的。 */
export const UPGRADE_PREVIEW_ITEM_LIMIT = 25;

export const UpgradeEpisodeContinuityPolicyInputSchema = z
  .object({
    scriptEpisodeId: z.string().trim().min(1),
    /**
     * 严格布尔值。只有显式 `true` 才写库，没有默认值也不做字符串转换，
     * 批量调用与编排路径不可能顺手「确认」掉。
     */
    confirmed: z.boolean().optional(),
  })
  .strict();

export type UpgradeEpisodeContinuityPolicyInput = z.input<
  typeof UpgradeEpisodeContinuityPolicyInputSchema
>;

/** 升级后会开始拦什么：按状态分桶的计数加有上限的非通过项列表。 */
export interface EpisodeContinuityUpgradeAudit {
  status: ContinuityAuditStatus;
  counts: {
    blocked: number;
    warning: number;
    unverifiable: number;
    unavailable: number;
  };
  /** 按审计顺序排列的非通过项，最多 `UPGRADE_PREVIEW_ITEM_LIMIT` 条。 */
  items: ContinuityAuditItem[];
  /** 被上限截掉的数量。 */
  omitted: number;
}

export interface EpisodeContinuityUpgradePreview {
  scriptEpisodeId: string;
  projectId: string;
  /** `projects.projectType`；项目行不存在时为 null。 */
  scenario: string | null;
  comicDrama: boolean;
  current: EpisodeContinuitySetting & { version: number };
  /** 场景默认值，执行强度不会低于 `current`。 */
  target: EpisodeContinuitySetting;
  /** `target` 与 `current` 不同：确认后才会写。 */
  changed: boolean;
  /** 本次调用写没写库。 */
  applied: boolean;
  /** 写之前还需要显式的 `confirmed: true`。 */
  requiresConfirmation: boolean;
  /** 调用结束后的剧集版本；未写入时保持原值。 */
  version: number;
  audit: EpisodeContinuityUpgradeAudit;
}

/**
 * 把一集的连续性执行强度升到场景默认值（D-016），一次只动一集、只在本项目内。
 *
 * 幂等与守卫：`expectedVersion` 必填，与行上 `version` 不一致返回 `version_conflict`
 * （`retryable`），过期的预览不会覆盖更新的决定；未传 `confirmed: true` 或本来就无需变更时
 * 返回 `reused`，不写行也不加版本。
 * 只升不降：策略永不改写，执行强度只取 `current` 与场景默认值里更强的那个，所以对已升级过的
 * 剧集再跑一次是空操作。
 * 无论写没写都会返回审计预览：升级后会被拦下的项与计数。
 */
export function upgradeEpisodeContinuityPolicy(
  db: MarkArtLandDb,
  context: OperationContext,
  input: UpgradeEpisodeContinuityPolicyInput,
): DomainResult<EpisodeContinuityUpgradePreview> {
  const projectId = context.projectId?.trim();
  if (!projectId) return domainFailure("invalid_input", "projectId is required");
  const parsed = UpgradeEpisodeContinuityPolicyInputSchema.safeParse(input);
  if (!parsed.success) {
    return domainFailure("invalid_input", "Invalid continuity upgrade input", {
      details: parsed.error.flatten(),
    });
  }
  // 查询带项目条件：别的项目的剧集在这里就是查不到。
  const current = db
    .select()
    .from(scriptEpisodes)
    .where(
      and(
        eq(scriptEpisodes.projectId, projectId),
        eq(scriptEpisodes.id, parsed.data.scriptEpisodeId),
      ),
    )
    .get();
  if (!current) return domainFailure("not_found", "Script episode not found");
  if (context.expectedVersion === undefined || !Number.isInteger(context.expectedVersion)) {
    return domainFailure("invalid_input", "expectedVersion is required");
  }
  if (context.expectedVersion !== current.version) {
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: current.version },
    });
  }
  const currentPolicy = ContinuityPolicySchema.safeParse(current.continuityPolicy);
  const currentEnforcement = ContinuityEnforcementSchema.safeParse(current.continuityEnforcement);
  if (!currentPolicy.success || !currentEnforcement.success) {
    return domainFailure("operation_failed", "Episode continuity settings are invalid");
  }

  const defaults = resolveEpisodeContinuityDefaults(db, projectId);
  const target: EpisodeContinuitySetting = {
    policy: currentPolicy.data,
    enforcement:
      ENFORCEMENT_STRENGTH[defaults.enforcement] > ENFORCEMENT_STRENGTH[currentEnforcement.data]
        ? defaults.enforcement
        : currentEnforcement.data,
  };
  const changed = target.enforcement !== currentEnforcement.data;

  if (parsed.data.confirmed !== true || !changed) {
    return domainSuccess(buildUpgradePreview(db, projectId, current, target, changed), [], {
      version: current.version,
      reused: true,
    });
  }

  // 上面读过一次版本，这里仍把版本写进条件：读与写之间的并发确认会在这里落空并返回冲突，
  // 而不是把更新的决定覆盖掉。
  const updated = db
    .update(scriptEpisodes)
    .set({
      continuityPolicy: target.policy,
      continuityEnforcement: target.enforcement,
      version: current.version + 1,
      updatedAt: now(),
    })
    .where(
      and(
        eq(scriptEpisodes.projectId, projectId),
        eq(scriptEpisodes.id, current.id),
        eq(scriptEpisodes.version, current.version),
      ),
    )
    .run();
  if (updated.changes === 0) {
    const latest = db
      .select({ version: scriptEpisodes.version })
      .from(scriptEpisodes)
      .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, current.id)))
      .get();
    return domainFailure("version_conflict", "Episode version conflict", {
      retryable: true,
      details: { currentVersion: latest?.version },
    });
  }
  const value = db
    .select()
    .from(scriptEpisodes)
    .where(and(eq(scriptEpisodes.projectId, projectId), eq(scriptEpisodes.id, current.id)))
    .get();
  if (!value) return domainFailure("operation_failed", "Script episode disappeared after update");
  return domainSuccess(
    {
      ...buildUpgradePreview(db, projectId, current, target, true),
      applied: true,
      requiresConfirmation: false,
      version: value.version,
    },
    [projectChange("script_episodes", { projectId, objectId: current.id })],
    { version: value.version, reused: false },
  );
}

/** `episode` 是算这份预览时的调用前快照，写入成功后用它拼「改前值」。 */
function buildUpgradePreview(
  db: MarkArtLandDb,
  projectId: string,
  episode: typeof scriptEpisodes.$inferSelect,
  target: EpisodeContinuitySetting,
  changed: boolean,
): EpisodeContinuityUpgradePreview {
  const audit = auditEpisodeContinuity(db, { projectId, episodeId: episode.id });
  const counts = { blocked: 0, warning: 0, unverifiable: 0, unavailable: 0 };
  for (const item of audit.items) {
    if (item.status === "blocked") counts.blocked += 1;
    else if (item.status === "warning") counts.warning += 1;
    else if (item.status === "unverifiable") counts.unverifiable += 1;
    else if (item.status === "unavailable") counts.unavailable += 1;
  }
  const defaults = resolveEpisodeContinuityDefaults(db, projectId);
  return {
    scriptEpisodeId: episode.id,
    projectId,
    scenario: defaults.scenario,
    comicDrama: defaults.comicDrama,
    current: {
      policy: episode.continuityPolicy,
      enforcement: episode.continuityEnforcement,
      version: episode.version,
    },
    target,
    changed,
    applied: false,
    requiresConfirmation: changed,
    version: episode.version,
    audit: {
      status: audit.status,
      counts,
      items: audit.items.slice(0, UPGRADE_PREVIEW_ITEM_LIMIT),
      omitted: Math.max(0, audit.items.length - UPGRADE_PREVIEW_ITEM_LIMIT),
    },
  };
}
