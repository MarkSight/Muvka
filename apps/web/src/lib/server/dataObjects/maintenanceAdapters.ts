/**
 * 启动期数据修复的登记表与执行入口。
 *
 * 数据通道：应用 bootstrap → {@link runStartupDataRepairs} → 各修复 owner（legacy 转换、资产路径恢复、
 * 存储路径归一、分镜去重、视频轨结算、项目资产对账）。
 * 边界：本模块不实现修复逻辑，只按固定顺序调用；每个修复自身幂等，重复启动不会重复改数据。
 * 不变量：
 *   1. 登记项必须与 `ownershipPolicy` 的写例外对应，每条都是一个启动期或清理期的合法直写路径；
 *   2. 数组顺序被 `maintenanceAdapters.test.ts` 断言锁定，增删或换序要同步改测试。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：
 * 本文件只登记各修复 owner、不直接写表，注释里不得出现调用形态的表写入。
 */
import type { MuvkaDb } from "@muvka/db";
import { projects } from "@muvka/db";
import { migrateAssetMentionIds } from "../assetMentionMigration";
import { reconcileProjectAssets } from "../assetReconcile";
import { recoverLegacyAssetMediaFromSessionSnapshots } from "../legacyAssetMediaRecovery";
import { ensureMediaCandidatesBackfilled } from "../mediaCandidates";
import { ensureStoryboardRowsRepaired } from "../storyboardsMaintenance";
import { repairSelectedVideoTrackStates } from "./trackCommands";

/** 一条直写例外的登记：谁在什么时机写哪些表、做什么、什么时候算做完。 */
export interface MaintenanceWriteContract {
  /** 登记键；`maintenanceAdapters.test.ts` 按固定顺序断言这组 id。 */
  id: string;
  /** 直写所在的文件路径，与 `ownershipPolicy` 的写例外一致。 */
  path: string;
  /** 触发时机：启动一次、项目清理，或只追加。 */
  trigger: "startup_once" | "project_purge" | "append_only";
  /** 这条修复会写到哪些表（表名，供 owner 策略核对）。 */
  tables: readonly string[];
  /** 修复做什么，一句话。 */
  action: string;
  /** 收敛条件：满足后重复运行不再改数据。 */
  settlement: string;
}

/** 全部维护期直写例外；顺序有意义，见文件头不变量。 */
export const MAINTENANCE_WRITE_CONTRACTS: readonly MaintenanceWriteContract[] = [
  {
    id: "legacy_rows",
    path: "packages/db/src/legacy.ts",
    trigger: "startup_once",
    tables: ["scriptWorkspaces", "scriptEpisodes", "storyboards", "videoTracks"],
    action: "convert legacy episode and relation projections before normal owners run",
    settlement: "idempotent once legacy rows and missing joins no longer exist",
  },
  {
    id: "legacy_asset_session_media",
    path: "apps/web/src/lib/server/legacyAssetMediaRecovery.ts",
    trigger: "startup_once",
    tables: ["agentSessions", "assets"],
    action: "restore missing asset image paths from exact durable session snapshots",
    settlement:
      "idempotent once every evidenced existing image path is restored or no evidence exists",
  },
  {
    id: "data_root_refs",
    path: "apps/web/src/lib/server/storageMigration.ts",
    trigger: "startup_once",
    tables: ["settings", "imageFlows", "agentSessions", "skillRegistry"],
    action: "rewrite machine-specific file references to Data Root-relative references",
    settlement: "idempotent once every stored reference is portable",
  },
  {
    id: "storyboard_repair",
    path: "apps/web/src/lib/server/storyboardsMaintenance.ts",
    trigger: "startup_once",
    tables: ["storyboards", "videoTracks", "mediaCandidates"],
    action:
      "merge duplicate storyboard rows and rewire normalized relations plus media candidate targets",
    settlement:
      "idempotent once duplicate logical keys and dangling pointers or candidate targets are absent",
  },
  {
    id: "selected_video_candidate_recovery",
    path: "apps/web/src/lib/server/dataObjects/trackCommands.ts",
    trigger: "startup_once",
    tables: ["videoTracks", "videoCandidates"],
    action: "settle tracks that already select a successful candidate with a stored file",
    settlement: "idempotent once every usable selected candidate has a succeeded track state",
  },
  {
    id: "project_purge",
    path: "apps/web/src/lib/server/projectDeletion.ts",
    trigger: "project_purge",
    tables: ["project-scoped aggregates"],
    action: "coordinate cross-aggregate deletion and selected Data Root cleanup",
    settlement: "project row and all project-scoped rows are absent",
  },
  {
    id: "usage_append",
    path: "apps/web/src/lib/server/usage.ts",
    trigger: "append_only",
    tables: ["usageRecords"],
    action: "append immutable metering observations",
    settlement: "records are never updated; project purge may delete the project partition",
  },
  {
    id: "asset_mention_ids",
    path: "apps/web/src/lib/server/assetMentionMigration.ts",
    trigger: "startup_once",
    tables: [
      "assets",
      "derivedAssets",
      "storyboards",
      "videoTracks",
      "scriptWorkspaces",
      "scriptEpisodes",
      "episodeProductionWorkspaces",
    ],
    action: "rewrite asset mention tokens that name exactly one project asset to id tokens",
    settlement: "idempotent once every remaining name token is unknown or ambiguous",
  },
];

/**
 * 启动时跑一轮数据修复；调用顺序就是依赖顺序，不要随意调整。
 *
 * 先恢复会话快照里的资产路径、再回填媒体候选、最后才逐项目对账：对账会把指向缺失文件的路径清空
 * （见 `assetReconcile`），恢复必须赶在清空之前，否则可恢复的路径会被当成丢失清掉。
 * 各修复自身幂等；这里不做错误兜底，抛出即中断启动，由调用方决定是否继续。
 */
export function runStartupDataRepairs(db: MuvkaDb): void {
  recoverLegacyAssetMediaFromSessionSnapshots(db);
  ensureStoryboardRowsRepaired(db);
  ensureMediaCandidatesBackfilled(db);
  repairSelectedVideoTrackStates(db);
  // 引用格式迁移放在分镜去重之后：分镜合并后的关联资产才是同名消歧的依据。
  migrateAssetMentionIds(db);
  for (const project of db.select({ id: projects.id }).from(projects).all())
    reconcileProjectAssets(db, project.id);
}
