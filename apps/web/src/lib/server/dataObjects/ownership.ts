/**
 * 数据对象归属登记表：声明每张表由哪个模块负责写、哪些路径是具名例外。
 *
 * 用途：`ownershipPolicy.test.ts` 按这里的白名单扫描 `app/api`、`lib/server`、`packages` 的源码
 * 文本，出现表写入调用形态的文件必须被登记，否则测试失败；`ownership.test.ts` 校验每张 schema 表
 * 恰好归类一次、append-only 表不被改成可更新。
 * 判据：
 *   1. `commandOwner` 是允许写这些表的模块（多个用 `;` 分隔），`queryOwner` 只负责读；
 *   2. 白名单按路径字符串比对——owner 文件移动或改名必须同步改这里，否则会被判越权写；
 *   3. `writeExceptions` 是具名维护路径，必须写清类别与理由；`temporaryDirectWriters` 是待清偿
 *      债务，必须带 `retireTask`，当前为空；
 *   4. 同一张表只能登记一次，重复时模块加载即抛错。
 * 边界：本文件是静态登记表，不执行校验、不碰数据库；`writePolicy` 表达意图，机器比对的是路径。
 * 被 `apps/web/src/lib/server/dataObjects/ownershipPolicy.test.ts` 按源码文本扫描：注释里不得出现
 * 调用形态的表写入。
 */

/** 表的写策略：`owner_only` 只允许 owner 写；`append_only` 只许追加行，不改已有行。 */
export type DataObjectWritePolicy = "owner_only" | "append_only";

/** 例外的类别：`purge` 项目清除、`legacy` 旧数据转换、`migration` 迁移与启动兼容、`maintenance` 维护修复、`bootstrap` 初始化种子、`archive` 项目包导入还原。 */
export type DataObjectExceptionKind =
  | "purge"
  | "legacy"
  | "migration"
  | "maintenance"
  | "bootstrap"
  | "archive";

/** 一条具名例外：哪个路径、因为什么可以绕过 owner 直写。 */
export interface DataObjectWriteException {
  /** 例外类别，见 {@link DataObjectExceptionKind}。 */
  kind: DataObjectExceptionKind;
  /** 仓库相对路径，必须指向 `.ts` 或 `.mjs` 文件；测试按它比对实际写入者。 */
  path: string;
  /** 保留理由；`ownership.test.ts` 要求长度 > 10。 */
  reason: string;
}

/** 待清偿的直写债务；当前登记表里为空，新增必须给出负责清除它的任务 id。 */
export interface TemporaryDirectWriter {
  /** 仓库相对路径，`.ts` 或 `.mjs`。 */
  path: string;
  /** 负责清偿的任务 id，形如 `T-E03-F01-071`；测试按此格式校验。 */
  retireTask: string;
}

/** 一个聚合的归属登记：表清单、命令/查询 owner、适配层与例外。 */
export interface DataObjectOwnership {
  /** 聚合名，与设计文档的分组对应，如 `production_runs`。 */
  aggregate: string;
  /** 本聚合覆盖的表名（`packages/db` 导出的 camelCase 标识符）。 */
  tables: readonly string[];
  /** 允许写这些表的模块路径，多个用 `;` 分隔。 */
  commandOwner: string;
  /** 读取这些表的归口模块路径；不进写入白名单。 */
  queryOwner: string;
  /** 人类可读的适配层清单，机器不校验。 */
  adapters: readonly string[];
  /** 写策略；表达意图，实际约束由测试与命令层各自守护。 */
  writePolicy: DataObjectWritePolicy;
  /** 具名直写例外；见 {@link DataObjectWriteException}。 */
  writeExceptions: readonly DataObjectWriteException[];
  /** 待清偿的直写债务；见 {@link TemporaryDirectWriter}。 */
  temporaryDirectWriters: readonly TemporaryDirectWriter[];
}

/** 项目彻底清除是跨聚合操作，由 `projectDeletion.ts` 统一收口，所有项目内聚合都挂这一条。 */
const purgeException: DataObjectWriteException = {
  kind: "purge",
  path: "apps/web/src/lib/server/projectDeletion.ts",
  reason: "Project purge coordinates cross-aggregate deletion and Data Root cleanup.",
};

/** 启动时的旧数据转换在命令 owner 之前修库，属于 legacy 例外。 */
const legacyException: DataObjectWriteException = {
  kind: "legacy",
  path: "packages/db/src/legacy.ts",
  reason: "Startup conversion repairs legacy rows before normal command owners run.",
};

/** 项目包导入在一个事务里跨聚合还原整个项目，只有这一个写入口；会话类表只经会话复制命令，不挂这条。 */
const archiveException: DataObjectWriteException = {
  kind: "archive",
  path: "apps/web/src/lib/server/projectArchive/importWriter.ts",
  reason: "Project archive import restores a whole project across aggregates in one transaction.",
};

/** 项目切片在内存切片库跨聚合写入本项目的行，只有这一个导出写入口。 */
const archiveSliceException: DataObjectWriteException = {
  kind: "archive",
  path: "apps/web/src/lib/server/projectArchive/slice.ts",
  reason: "Project archive slice populates the in-memory export database from project rows.",
};

/**
 * 全部数据对象的归属登记；覆盖 `packages/db/src/schema.ts` 导出的每一张表。
 *
 * 新增表时在这里补一条，否则 `ownership.test.ts` 的「每张表恰好归类一次」会失败。
 */
export const DATA_OBJECT_OWNERSHIP: readonly DataObjectOwnership[] = [
  {
    aggregate: "identity",
    tables: ["users", "authSessions"],
    commandOwner: "apps/web/src/lib/server/auth.ts",
    queryOwner: "apps/web/src/lib/server/auth.ts",
    adapters: ["apps/web/src/app/api/auth"],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "project",
    tables: ["projects"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/projectCommands.ts; apps/web/src/lib/server/projectDeletion.ts",
    queryOwner: "apps/web/src/lib/server/guard.ts",
    adapters: [
      "apps/web/src/app/api/projects/route.ts",
      "apps/web/src/app/api/projects/[projectId]",
    ],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "system_settings",
    tables: ["settings"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/continuityGenerationAckCommands.ts; apps/web/src/lib/server/dataObjects/systemConfigCommands.ts; apps/web/src/lib/server/agentSettings.ts; apps/web/src/lib/server/agentConversations.ts; apps/web/src/lib/server/modelDiscoveryCache.ts; apps/web/src/lib/server/workflowGuide.ts; apps/web/src/lib/server/auth.ts; apps/web/src/lib/server/commerce.ts; apps/web/src/lib/server/personalModels.ts; apps/web/src/lib/server/automationPolicyStore.ts",
    queryOwner:
      "apps/web/src/lib/server/agentSettings.ts; apps/web/src/lib/server/dataObjects/continuityGenerationAckCommands.ts; apps/web/src/lib/server/outboundNetworkSettings.ts; apps/web/src/lib/server/automationPolicy.ts; apps/web/src/lib/server/automationPolicyStore.ts",
    adapters: ["apps/web/src/app/api/settings"],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/dataObjects/creationThreadCommands.ts",
        reason:
          "Persists immutable creation.thread.request.<authenticated-user/request-hash> idempotency fingerprints and tombstones atomically with thread creation.",
      },
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason:
          "Storage root migration rewrites persisted Data Root references in one maintenance pass.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "narrative",
    tables: [
      "novels",
      "storyBible",
      "novelMemory",
      "chapters",
      "chapterEvents",
      "characterBios",
      "worldbuilding",
      "episodeOutlines",
      "creativeMemory",
    ],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/narrativeCommands.ts; apps/web/src/lib/server/novelOrdering.ts; apps/web/src/lib/server/novelTasks.ts; apps/web/src/lib/server/agent.ts",
    queryOwner:
      "apps/web/src/lib/server/dataObjects/narrativeCommands.ts; apps/web/src/lib/server/projectTextSearch.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/novel",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "documents",
    tables: [
      "scriptWorkspaces",
      "scriptEpisodes",
      "episodeProductionWorkspaces",
      "productionWorkspaces",
    ],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/documentCommands.ts; apps/web/src/lib/server/dataObjects/scriptEpisodeCommands.ts; apps/web/src/lib/server/dataObjects/continuityCommands.ts; apps/web/src/lib/server/dataObjects/projectCommands.ts; apps/web/src/lib/server/canvasNodes.ts; apps/web/src/lib/server/dataObjects/episodeRevisionCommands.ts; apps/web/src/lib/server/dataObjects/creativePlanCommands.ts; apps/web/src/lib/server/agent.ts",
    queryOwner:
      "apps/web/src/lib/server/dataObjects/documentCommands.ts; apps/web/src/lib/server/dataObjects/continuityCommands.ts; apps/web/src/lib/server/dataObjects/episodeRevisionCommands.ts; apps/web/src/lib/server/projectTextSearch.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/workspaces",
      "apps/web/src/app/api/projects/[projectId]/episodes",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
      archiveException,
      archiveSliceException,
      {
        kind: "migration",
        path: "apps/web/src/lib/server/assetMentionMigration.ts",
        reason:
          "One-time format migration rewrites stored asset mention name tokens to ids while keeping updatedAt.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "continuity",
    tables: ["episodeCharacterBindings"],
    commandOwner: "apps/web/src/lib/server/dataObjects/continuityCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/continuityCommands.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/continuity",
      "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/continuity/ack",
      "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/continuity/auto-repair",
      "apps/web/src/lib/server/agent.ts",
      "apps/web/src/lib/server/workers.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      archiveException,
      archiveSliceException,
      {
        kind: "migration",
        path: "packages/db/src/migrate.ts",
        reason:
          "Database startup compatibility converges continuity bindings before command owners run.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "assets",
    tables: ["assets", "derivedAssets", "scriptEpisodeAssets"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/assetCommands.ts; apps/web/src/lib/server/dataObjects/generationStateTransitions.ts; apps/web/src/lib/server/dataObjects/scriptEpisodeCommands.ts; apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/assetReconcile.ts; apps/web/src/lib/server/mediaCandidates.ts; apps/web/src/lib/server/featureCards.ts; apps/web/src/lib/server/promptGeneration.ts; apps/web/src/lib/server/workers.ts; apps/web/src/lib/server/agent.ts",
    queryOwner:
      "apps/web/src/lib/server/dataObjects/assetCommands.ts; apps/web/src/lib/server/assetMentionCatalog.ts; apps/web/src/lib/server/projectTextSearch.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/assets",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
      archiveException,
      archiveSliceException,
      {
        kind: "migration",
        path: "apps/web/src/lib/server/assetMentionMigration.ts",
        reason:
          "One-time format migration rewrites stored asset mention name tokens to ids while keeping updatedAt.",
      },
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/legacyAssetMediaRecovery.ts",
        reason:
          "Startup recovery restores only transcript-evidenced legacy asset images that still exist under Data Root.",
      },
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason:
          "Storage migration rewrites persisted asset file references after a Data Root move.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "voice_profiles",
    tables: ["voiceProfiles"],
    commandOwner: "apps/web/src/lib/server/dataObjects/voiceProfileCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/voiceProfileCommands.ts",
    adapters: [],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "sound_library",
    tables: ["soundLibraryEntries"],
    commandOwner: "apps/web/src/lib/server/dataObjects/soundLibraryCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/soundLibraryCommands.ts",
    adapters: [],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "project_sound_choices",
    tables: ["projectSoundChoices"],
    commandOwner: "apps/web/src/lib/server/dataObjects/projectSoundChoiceCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/projectSoundChoiceCommands.ts",
    adapters: [],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "storyboards",
    tables: [
      "imageFlows",
      "storyboards",
      "storyboardAssets",
      "mediaCandidates",
      "mediaCandidateSources",
    ],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/storyboardCommands.ts; apps/web/src/lib/server/dataObjects/generationStateTransitions.ts; apps/web/src/lib/server/dataObjects/scriptEpisodeCommands.ts; apps/web/src/lib/server/storyboardWrite.ts; apps/web/src/lib/server/mediaCandidates.ts; apps/web/src/lib/server/deliveryTrackMaster.ts; apps/web/src/lib/server/deliveryAssembly.ts; apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/promptGeneration.ts; apps/web/src/lib/server/workers.ts; apps/web/src/lib/server/taskCancellationEffects.ts; apps/web/src/lib/server/deliveryCompilation.ts; apps/web/src/lib/server/agent.ts",
    queryOwner:
      "apps/web/src/lib/server/dataObjects/storyboardCommands.ts; apps/web/src/lib/server/assetMentionCatalog.ts; apps/web/src/lib/server/projectTextSearch.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/storyboards",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
      archiveException,
      archiveSliceException,
      {
        kind: "migration",
        path: "apps/web/src/lib/server/assetMentionMigration.ts",
        reason:
          "One-time format migration rewrites stored asset mention name tokens to ids while keeping updatedAt.",
      },
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/storyboardsMaintenance.ts",
        reason:
          "Startup maintenance repairs duplicate storyboard rows and their relation projections.",
      },
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/dataObjects/creationScopeAudit.ts",
        reason:
          "Explicit scope-projection repair (首页会话式生成与项目选择 D-022) re-derives media_candidates.scope_id from the owning creation scope.",
      },
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason: "Storage migration rewrites image-flow result references after a Data Root move.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "video_tracks",
    tables: ["videoTracks", "videoTrackStoryboards", "videoTrackReferences", "videoCandidates"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/trackCommands.ts; apps/web/src/lib/server/dataObjects/generationStateTransitions.ts; apps/web/src/lib/server/dataObjects/scriptEpisodeCommands.ts; apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/trackBuild.ts; apps/web/src/lib/server/videoRemoteRecovery.ts; apps/web/src/lib/server/agent.ts",
    queryOwner:
      "apps/web/src/lib/server/dataObjects/trackCommands.ts; apps/web/src/lib/server/assetMentionCatalog.ts; apps/web/src/lib/server/projectTextSearch.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/tracks",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
      archiveException,
      archiveSliceException,
      {
        kind: "migration",
        path: "apps/web/src/lib/server/assetMentionMigration.ts",
        reason:
          "One-time format migration rewrites stored asset mention name tokens to ids while keeping updatedAt.",
      },
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/storyboardsMaintenance.ts",
        reason: "Storyboard maintenance rewires video-track relations after duplicate row repair.",
      },
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason:
          "Storage migration rewrites persisted asset file references after a Data Root move.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "delivery_gates",
    tables: ["deliveryGateRuns", "deliveryGateResults"],
    commandOwner: "apps/web/src/lib/server/dataObjects/deliveryGateCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/deliveryGateCommands.ts",
    adapters: [
      "apps/web/src/lib/server/deliveryGateEvaluator.ts",
      "apps/web/src/lib/server/workflowReviewGate.ts",
      "apps/web/src/lib/server/deliveryGateAssertion.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "delivery_timelines",
    tables: ["deliveryTimelines", "deliveryTimelineItems"],
    commandOwner: "apps/web/src/lib/server/deliveryTimeline.ts",
    queryOwner: "apps/web/src/lib/server/deliveryTimeline.ts",
    adapters: [
      "apps/web/src/lib/server/workers.ts",
      "apps/web/src/app/p/[projectId]/delivery/page.tsx",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "delivery_compilations",
    tables: ["deliveryCompilations", "deliveryCompilationMembers"],
    commandOwner: "apps/web/src/lib/server/deliveryCompilation.ts",
    queryOwner: "apps/web/src/lib/server/deliveryCompilation.ts",
    adapters: ["apps/web/src/app/p/[projectId]/delivery/page.tsx"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "delivery_variant_groups",
    tables: ["deliveryVariantGroups", "deliveryVariantMembers"],
    commandOwner: "apps/web/src/lib/server/dataObjects/variantGroupCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/variantGroupCommands.ts",
    adapters: [
      "apps/web/src/lib/server/promoClipPipeline.ts",
      "apps/web/src/app/p/[projectId]/delivery/page.tsx",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "promo_batches",
    tables: ["promoBatchRuns"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/promoBatchCommands.ts; apps/web/src/app/api/projects/[projectId]/batches/[batchId]/actions.ts",
    queryOwner: "apps/web/src/lib/server/promoBatchView.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/batches"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "tasks",
    tables: ["tasks"],
    commandOwner:
      "packages/tasks/src/center.ts; apps/web/src/lib/server/taskRetry.ts; apps/web/src/lib/server/workers.ts",
    queryOwner: "packages/tasks/src/center.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/tasks"],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/promoBatchOrchestrator.ts",
        reason:
          "Promo batch orchestration annotates the completed recipe task with durable lineage before dispatching the next stage.",
      },
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/dataObjects/creationScopeAudit.ts",
        reason:
          "Explicit scope-projection repair (首页会话式生成与项目选择 D-022) re-derives tasks.scope_id from the owning creation scope; the read path never calls it.",
      },
      {
        kind: "maintenance",
        path: "scripts/oneoff-recover-hailuo-20261004.mjs",
        reason: "One-off recovery seeds pending task rows to retry lost Hailuo generations.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    // generationEvents 是请求级 append-only 过程日志：仅随所属 generationRequest 的级联删除
    // （项目彻底清除、范围删除）一并移除，purge 例外据此成立；保留口径见 INV-4（2026-11-06 修订）。
    aggregate: "creation_home",
    tables: [
      "creationScopes",
      "creationThreads",
      "mediaAssetVersions",
      "mediaAssetMemberships",
      "generationRequests",
      "generationRequestInputs",
      "generationAttempts",
      "generationRequestOutputs",
      "generationEvents",
    ],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/creationThreadCommands.ts; apps/web/src/lib/server/creationThreadTitle.ts; apps/web/src/lib/server/dataObjects/generationRequestCommands.ts; apps/web/src/lib/server/dataObjects/mediaVersionCommands.ts; apps/web/src/lib/server/dataObjects/mediaMembershipCommands.ts; apps/web/src/lib/server/dataObjects/mediaVersionGc.ts; apps/web/src/lib/server/privateCreationDeletion.ts",
    queryOwner:
      "apps/web/src/lib/server/creationScopeGuard.ts; apps/web/src/lib/server/dataObjects/creationScopeAudit.ts",
    adapters: [
      "apps/web/src/app/api/creation/threads",
      "apps/web/src/app/api/creation/assets",
      "apps/web/src/app/api/generations",
      "apps/web/src/app/api/media-versions/[id]/copy-to-project",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      {
        kind: "migration",
        path: "packages/db/src/migrate.ts",
        reason:
          "Startup backfill derives project creation scopes and the tasks/media_candidates scope projection in one transaction (D-022).",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "providers",
    tables: [
      "providerConfigs",
      "providerFileReferences",
      "providerSkillReferences",
      "modelBindings",
    ],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts; apps/web/src/lib/server/providerReferences.ts; apps/web/src/lib/server/defaultModels.ts; apps/web/src/lib/server/projectModelOverride.ts; apps/web/src/lib/server/secrets.ts; apps/web/src/app/api/providers/[providerId]/test/route.ts; apps/web/src/app/api/me/providers/[providerId]/test/route.ts",
    queryOwner:
      "apps/web/src/lib/server/connectionStatus.ts; apps/web/src/lib/server/providerConfigResolution.ts; apps/web/src/lib/server/projectModelOverride.ts",
    adapters: [
      "apps/web/src/app/api/providers",
      "apps/web/src/app/api/me/providers",
      "apps/web/src/app/api/settings/bindings/route.ts",
      "apps/web/src/app/api/projects/[projectId]/model-override/route.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      {
        kind: "maintenance",
        path: "scripts/oneoff-import-studio-workflows-20261005.mjs",
        reason:
          "One-off studio workflow import rebinds default model slots while seeding the workflows.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    /**
     * 用户自有的 provider 声明（不是凭证）；见
     * docs/designs/2026-09-21-api-connections-design.md D-005/D-006。
     * 可见声明集合的读取统一走 `providerDefinitions.ts`，写入归 `systemConfigCommands.ts`。
     */
    aggregate: "personal_provider_definitions",
    tables: ["personalProviderDefinitions"],
    commandOwner: "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts",
    queryOwner: "apps/web/src/lib/server/providerDefinitions.ts",
    adapters: ["apps/web/src/app/api/me/providers"],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [],
  },
  {
    /**
     * 拉片报告、镜头与「作为参考」的分镜建议值（拉片设计 D-801、D-806）。
     * 建议表只存建议，采纳一律经分镜写入 owner，不在这里写分镜。
     */
    aggregate: "reference_breakdowns",
    tables: ["referenceBreakdowns", "referenceBreakdownShots", "storyboardReferenceSuggestions"],
    commandOwner: "apps/web/src/lib/server/dataObjects/referenceBreakdownCommands.ts",
    queryOwner: "apps/web/src/lib/server/referenceBreakdownView.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/reference-breakdowns"],
    writePolicy: "owner_only",
    writeExceptions: [
      {
        kind: "purge",
        path: "apps/web/src/lib/server/projectDeletion.ts",
        reason: "Project purge deletes the reference breakdown, shot and suggestion rows.",
      },
      archiveException,
      archiveSliceException,
    ],
    temporaryDirectWriters: [],
  },
  {
    /** 个人连接的试生成记录，按用户而不是按项目隔离（模型参数设计 D-1211）。 */
    aggregate: "provider_trials",
    tables: ["providerTrials"],
    commandOwner: "apps/web/src/lib/server/dataObjects/providerTrialCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/providerTrialCommands.ts",
    adapters: [
      "apps/web/src/app/api/me/providers/[providerId]/trials/route.ts",
      "apps/web/src/app/api/me/provider-trials",
    ],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "creative_catalogs",
    tables: ["directorStyles", "genreStrategies"],
    commandOwner: "apps/web/src/lib/server/backgroundWarmup.ts",
    queryOwner: "apps/web/src/lib/server/agent.ts",
    adapters: ["apps/web/src/lib/server/backgroundWarmup.ts"],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      archiveException,
      archiveSliceException,
      {
        kind: "bootstrap",
        path: "apps/web/src/lib/server/backgroundWarmup.ts",
        reason: "Application bootstrap inserts builtin creative catalog rows when they are absent.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "version_records",
    tables: ["versionSnapshots"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/documentCommands.ts; apps/web/src/lib/server/dataObjects/episodeRevisionCommands.ts; apps/web/src/lib/server/episodeRevisionSnapshot.ts; apps/web/src/lib/server/episodeRevisionRetention.ts",
    queryOwner:
      "apps/web/src/app/api/projects/[projectId]/workspaces/[kind]/versions/route.ts; apps/web/src/lib/server/episodeRevisionSerializer.ts",
    adapters: [
      "apps/web/src/lib/server/dataObjects/documentCommands.ts",
      "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/revisions/route.ts",
    ],
    writePolicy: "append_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "episode_revisions",
    tables: ["episodeRevisionHeads"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/episodeRevisionCommands.ts; apps/web/src/lib/server/episodeRevisionSnapshot.ts",
    queryOwner: "apps/web/src/lib/server/episodeRevisionSerializer.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/revisions/route.ts"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "review_annotations",
    tables: ["reviewAnnotations"],
    commandOwner: "apps/web/src/lib/server/dataObjects/reviewAnnotationCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/reviewAnnotationCommands.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/review-annotations/route.ts"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "agent_sessions",
    tables: ["agentSessions"],
    commandOwner: "apps/web/src/lib/server/agentConversations.ts",
    queryOwner: "apps/web/src/lib/server/agentConversations.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/agent/conversations"],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason:
          "Storage migration rewrites persisted conversation chunk references after a root move.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    /**
     * 排队输入是尚未交给 Agent 的用户原话，回合运行期间会被并发写入，所以独立成表（见 Agent 排队设计 D-1002）。
     * 命令与查询同一个模块；取出即删除，调用方拿到的行已不在队列。
     */
    aggregate: "agent_queued_inputs",
    tables: ["agentQueuedInputs"],
    commandOwner: "apps/web/src/lib/server/dataObjects/agentQueueCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/agentQueueCommands.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/agent/queue",
      "apps/web/src/lib/server/agentTurnRunner.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "agent_decision_candidates",
    tables: ["agentDecisionCandidates"],
    commandOwner: "apps/web/src/lib/server/dataObjects/decisionCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/decisionCommands.ts",
    adapters: [
      "apps/web/src/lib/server/agentDecisionExtraction.ts",
      "apps/web/src/app/api/projects/[projectId]/agent-memory/route.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "agent_context_pins",
    tables: ["agentContextPins"],
    commandOwner: "apps/web/src/lib/server/dataObjects/contextPinCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/contextPinCommands.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/agent-memory/route.ts"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "approval_records",
    tables: ["approvalEvents"],
    commandOwner: "apps/web/src/lib/server/approvalHost.ts; packages/db/src/approvalEvents.ts",
    queryOwner: "apps/web/src/lib/server/approvalHost.ts; packages/db/src/approvalEvents.ts",
    adapters: ["apps/web/src/lib/server/approvalHost.ts"],
    writePolicy: "append_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "skills",
    tables: ["skillRegistry", "skillRoutes"],
    commandOwner:
      "apps/web/src/lib/server/skills.ts; apps/web/src/lib/server/skillRouting/config.ts",
    queryOwner:
      "apps/web/src/lib/server/skills.ts; apps/web/src/lib/server/skillRouting/resolver.ts",
    adapters: ["apps/web/src/app/api/skills", "apps/web/src/app/api/settings/skill-routes"],
    writePolicy: "owner_only",
    writeExceptions: [
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason: "Storage migration rewrites user skill paths after a Data Root move.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "scenarios",
    tables: ["scenarioConfigs"],
    commandOwner: "apps/web/src/lib/server/scenarios.ts",
    queryOwner: "apps/web/src/lib/server/scenarios.ts",
    adapters: ["apps/web/src/app/api/scenarios"],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "usage_records",
    tables: ["usageRecords"],
    commandOwner: "apps/web/src/lib/server/usage.ts",
    queryOwner: "apps/web/src/lib/server/usage.ts",
    adapters: ["apps/web/src/app/api/usage/route.ts"],
    writePolicy: "append_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "workflow_files",
    tables: ["comfyApiFiles"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts; apps/web/src/lib/server/comfyAdapt.ts",
    queryOwner: "apps/web/src/lib/server/comfyAdapt.ts",
    adapters: ["apps/web/src/app/api/comfy-files"],
    writePolicy: "owner_only",
    writeExceptions: [
      {
        kind: "maintenance",
        path: "scripts/oneoff-import-studio-workflows-20261005.mjs",
        reason:
          "One-off studio workflow import seeds content-addressed comfyApiFiles rows idempotently.",
      },
    ],
    temporaryDirectWriters: [],
  },
  {
    // 统一的生产运行（contracts.md RUN；表在 A-04 冻结）。运行/操作/事件的写归 E，
    // 质量证据归 G、交付时间线归 H，各自走已有聚合；计划事实留在 documents / version_records 聚合。
    // `productionEvents` 保持 `owner_only` 而不是 `append_only`，只为让 owner 能回写 outbox 的
    // `dispatchedAt` 标记；载荷本身按命令契约只追加。
    aggregate: "production_runs",
    tables: ["productionRuns", "productionOperations", "productionEvents"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/productionRunCommands.ts; apps/web/src/lib/server/operationRuns.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/productionRunCommands.ts",
    adapters: [],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    // 只追加的预算凭证；纠错凭证用 `reversalOf` 指向原凭证，不改原行。
    aggregate: "production_budget",
    tables: ["productionBudgetEvents"],
    commandOwner: "apps/web/src/lib/server/dataObjects/productionRunCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/productionRunCommands.ts",
    adapters: [],
    writePolicy: "append_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    // 模型工作流定义、操作节点修订与命令回执（ON）；写入归 operationCommands.ts。
    aggregate: "workflow_definitions",
    tables: [
      "workflowDefinitions",
      "operationNodeRevisions",
      "operationEdges",
      "operationCommandReceipts",
    ],
    commandOwner: "apps/web/src/lib/server/dataObjects/operationCommands.ts",
    queryOwner: "apps/web/src/lib/server/operationReadModel.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/workflow"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, archiveException, archiveSliceException],
    temporaryDirectWriters: [],
  },
] as const;

/** 表名 → 归属登记；模块加载时构建一次，供命令层与测试按表查询。 */
export const ownershipByTable = new Map<string, DataObjectOwnership>();

// 重复归类直接抛错：模糊归属必须在启动时就暴露，不能等运行时静默取到其中一条。
for (const ownership of DATA_OBJECT_OWNERSHIP) {
  for (const table of ownership.tables) {
    if (ownershipByTable.has(table)) {
      throw new Error(`Duplicate data object ownership for table: ${table}`);
    }
    ownershipByTable.set(table, ownership);
  }
}
