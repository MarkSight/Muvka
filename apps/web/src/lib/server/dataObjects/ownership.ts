export type DataObjectWritePolicy = "owner_only" | "append_only";
export type DataObjectExceptionKind =
  | "purge"
  | "legacy"
  | "migration"
  | "maintenance"
  | "bootstrap";

export interface DataObjectWriteException {
  kind: DataObjectExceptionKind;
  path: string;
  reason: string;
}

export interface TemporaryDirectWriter {
  path: string;
  retireTask: string;
}

export interface DataObjectOwnership {
  aggregate: string;
  tables: readonly string[];
  commandOwner: string;
  queryOwner: string;
  adapters: readonly string[];
  writePolicy: DataObjectWritePolicy;
  writeExceptions: readonly DataObjectWriteException[];
  temporaryDirectWriters: readonly TemporaryDirectWriter[];
}

const purgeException: DataObjectWriteException = {
  kind: "purge",
  path: "apps/web/src/lib/server/projectDeletion.ts",
  reason: "Project purge coordinates cross-aggregate deletion and Data Root cleanup.",
};

const legacyException: DataObjectWriteException = {
  kind: "legacy",
  path: "packages/db/src/legacy.ts",
  reason: "Startup conversion repairs legacy rows before normal command owners run.",
};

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
      "apps/web/src/lib/server/dataObjects/projectCommands.ts (planned); apps/web/src/lib/server/projectDeletion.ts",
    queryOwner: "apps/web/src/lib/server/guard.ts",
    adapters: [
      "apps/web/src/app/api/projects/route.ts",
      "apps/web/src/app/api/projects/[projectId]",
    ],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [
      {
        path: "apps/web/src/app/api/projects/route.ts",
        retireTask: "T-E05-F01-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/route.ts",
        retireTask: "T-E05-F01-001",
      },
    ],
  },
  {
    aggregate: "system_settings",
    tables: ["settings"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts (planned); apps/web/src/lib/server/agentSettings.ts",
    queryOwner: "apps/web/src/lib/server/agentSettings.ts",
    adapters: ["apps/web/src/app/api/settings"],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason:
          "Storage root migration rewrites persisted Data Root references in one maintenance pass.",
      },
    ],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E05-F03-001" },
      {
        path: "apps/web/src/lib/server/modelDiscoveryCache.ts",
        retireTask: "T-E05-F02-001",
      },
    ],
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
      "apps/web/src/lib/server/dataObjects/narrativeCommands.ts (planned); apps/web/src/lib/server/novelOrdering.ts; apps/web/src/lib/server/novelTasks.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/narrativeCommands.ts (planned)",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/novel",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E02-F06-001" },
      { path: "apps/web/src/lib/server/workers.ts", retireTask: "T-E02-F06-001" },
      {
        path: "apps/web/src/lib/server/textGenerationStateRecovery.ts",
        retireTask: "T-E02-F06-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/novel/route.ts",
        retireTask: "T-E02-F06-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/novel/bible/route.ts",
        retireTask: "T-E02-F06-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/chapters/extract/route.ts",
        retireTask: "T-E02-F06-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/novel/chapters/write/route.ts",
        retireTask: "T-E02-F06-001",
      },
    ],
  },
  {
    aggregate: "documents",
    tables: [
      "scriptWorkspaces",
      "scriptEpisodes",
      "episodeProductionWorkspaces",
      "productionWorkspaces",
    ],
    commandOwner: "apps/web/src/lib/server/dataObjects/documentCommands.ts (planned)",
    queryOwner: "apps/web/src/lib/server/dataObjects/documentCommands.ts (planned)",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/workspaces",
      "apps/web/src/app/api/projects/[projectId]/episodes",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, legacyException],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E02-F03-001" },
      { path: "apps/web/src/lib/server/canvasNodes.ts", retireTask: "T-E04-F01-001" },
      { path: "apps/web/src/lib/server/workers.ts", retireTask: "T-E02-F03-001" },
      { path: "apps/web/src/app/api/projects/route.ts", retireTask: "T-E02-F02-001" },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/route.ts",
        retireTask: "T-E02-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/route.ts",
        retireTask: "T-E02-F04-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/extract/route.ts",
        retireTask: "T-E02-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/workspaces/[kind]/route.ts",
        retireTask: "T-E02-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/canvas/[episodeId]/route.ts",
        retireTask: "T-E02-F02-001",
      },
    ],
  },
  {
    aggregate: "assets",
    tables: ["assets", "derivedAssets", "scriptEpisodeAssets", "audioBindings"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/assetCommands.ts (planned); apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/assetReconcile.ts; apps/web/src/lib/server/mediaCandidates.ts; apps/web/src/lib/server/promptGeneration.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/assetCommands.ts (planned)",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/assets",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, legacyException],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E03-F02-001" },
      { path: "apps/web/src/lib/server/workers.ts", retireTask: "T-E03-F03-001" },
      {
        path: "apps/web/src/lib/server/taskCancellationEffects.ts",
        retireTask: "T-E03-F03-001",
      },
      { path: "apps/web/src/lib/server/canvasNodes.ts", retireTask: "T-E03-F02-001" },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/[assetId]/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/[assetId]/derive/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/derived/[derivedId]/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/derived/[derivedId]/promote/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/import/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/assets/generate/route.ts",
        retireTask: "T-E03-F03-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/canvas/edit/route.ts",
        retireTask: "T-E03-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/route.ts",
        retireTask: "T-E02-F04-001",
      },
    ],
  },
  {
    aggregate: "storyboards",
    tables: ["imageFlows", "storyboards", "storyboardAssets", "mediaCandidates"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/storyboardCommands.ts (planned); apps/web/src/lib/server/storyboardWrite.ts; apps/web/src/lib/server/mediaCandidates.ts; apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/promptGeneration.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/storyboardCommands.ts (planned)",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/storyboards",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/storyboardsMaintenance.ts",
        reason:
          "Startup maintenance repairs duplicate storyboard rows and their relation projections.",
      },
      {
        kind: "migration",
        path: "apps/web/src/lib/server/storageMigration.ts",
        reason: "Storage migration rewrites image-flow result references after a Data Root move.",
      },
    ],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E04-F01-001" },
      {
        path: "apps/web/src/app/api/projects/[projectId]/canvas/link/route.ts",
        retireTask: "T-E04-F01-001",
      },
      { path: "apps/web/src/lib/server/workers.ts", retireTask: "T-E04-F03-001" },
      { path: "apps/web/src/lib/server/canvasNodes.ts", retireTask: "T-E04-F01-001" },
      {
        path: "apps/web/src/lib/server/taskCancellationEffects.ts",
        retireTask: "T-E04-F03-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/canvas/edit/route.ts",
        retireTask: "T-E04-F01-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/route.ts",
        retireTask: "T-E02-F04-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/storyboards/route.ts",
        retireTask: "T-E04-F01-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/storyboards/generate/route.ts",
        retireTask: "T-E04-F03-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/storyboards/tts/route.ts",
        retireTask: "T-E04-F03-001",
      },
    ],
  },
  {
    aggregate: "video_tracks",
    tables: ["videoTracks", "videoTrackStoryboards", "videoTrackReferences", "videoCandidates"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/trackCommands.ts (planned); apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/trackBuild.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/trackCommands.ts (planned)",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/tracks",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
      {
        kind: "maintenance",
        path: "apps/web/src/lib/server/storyboardsMaintenance.ts",
        reason: "Storyboard maintenance rewires video-track relations after duplicate row repair.",
      },
    ],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E04-F02-001" },
      { path: "apps/web/src/lib/server/videoRemoteRecovery.ts", retireTask: "T-E04-F03-001" },
      { path: "apps/web/src/lib/server/workers.ts", retireTask: "T-E04-F03-001" },
      { path: "apps/web/src/lib/server/canvasNodes.ts", retireTask: "T-E04-F02-001" },
      {
        path: "apps/web/src/lib/server/taskCancellationEffects.ts",
        retireTask: "T-E04-F03-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/canvas/link/route.ts",
        retireTask: "T-E04-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/route.ts",
        retireTask: "T-E02-F04-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/tracks/[trackId]/route.ts",
        retireTask: "T-E04-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/tracks/generate/route.ts",
        retireTask: "T-E04-F03-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/tracks/prompt/route.ts",
        retireTask: "T-E04-F03-001",
      },
    ],
  },
  {
    aggregate: "tasks",
    tables: ["tasks"],
    commandOwner: "packages/tasks/src/center.ts",
    queryOwner: "packages/tasks/src/center.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/tasks"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/taskRetry.ts", retireTask: "T-E03-F03-001" },
    ],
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
      "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts (planned); apps/web/src/lib/server/providerReferences.ts; apps/web/src/lib/server/defaultModels.ts; apps/web/src/lib/server/secrets.ts",
    queryOwner: "apps/web/src/lib/server/connectionStatus.ts",
    adapters: ["apps/web/src/app/api/providers", "apps/web/src/app/api/settings/bindings/route.ts"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [
      { path: "apps/web/src/app/api/providers/route.ts", retireTask: "T-E05-F02-001" },
      {
        path: "apps/web/src/app/api/providers/[providerId]/route.ts",
        retireTask: "T-E05-F02-001",
      },
      {
        path: "apps/web/src/app/api/providers/[providerId]/test/route.ts",
        retireTask: "T-E05-F02-001",
      },
      {
        path: "apps/web/src/app/api/settings/bindings/route.ts",
        retireTask: "T-E05-F02-001",
      },
    ],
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
    commandOwner: "apps/web/src/lib/server/dataObjects/documentCommands.ts (planned)",
    queryOwner: "apps/web/src/app/api/projects/[projectId]/workspaces/[kind]/versions/route.ts",
    adapters: ["apps/web/src/lib/server/dataObjects/documentCommands.ts (planned)"],
    writePolicy: "append_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [
      {
        path: "apps/web/src/app/api/projects/[projectId]/workspaces/[kind]/route.ts",
        retireTask: "T-E02-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/route.ts",
        retireTask: "T-E02-F02-001",
      },
      {
        path: "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/workspaces/[kind]/route.ts",
        retireTask: "T-E02-F02-001",
      },
    ],
  },
  {
    aggregate: "agent_sessions",
    tables: ["agentSessions"],
    commandOwner: "apps/web/src/lib/server/agentConversations.ts (planned)",
    queryOwner: "apps/web/src/lib/server/agentConversations.ts (planned)",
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
    temporaryDirectWriters: [
      { path: "apps/web/src/lib/server/agent.ts", retireTask: "T-E05-F03-001" },
    ],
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
    commandOwner: "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts (planned)",
    queryOwner: "apps/web/src/lib/server/comfyAdapt.ts",
    adapters: ["apps/web/src/app/api/comfy-files"],
    writePolicy: "owner_only",
    writeExceptions: [],
    temporaryDirectWriters: [
      { path: "apps/web/src/app/api/comfy-files/route.ts", retireTask: "T-E05-F02-001" },
      {
        path: "apps/web/src/app/api/comfy-files/[fileId]/route.ts",
        retireTask: "T-E05-F02-001",
      },
      { path: "apps/web/src/lib/server/comfyAdapt.ts", retireTask: "T-E05-F02-001" },
    ],
  },
] as const;

export const ownershipByTable = new Map<string, DataObjectOwnership>();

for (const ownership of DATA_OBJECT_OWNERSHIP) {
  for (const table of ownership.tables) {
    if (ownershipByTable.has(table)) {
      throw new Error(`Duplicate data object ownership for table: ${table}`);
    }
    ownershipByTable.set(table, ownership);
  }
}
