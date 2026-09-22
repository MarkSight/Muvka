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
      "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts; apps/web/src/lib/server/agentSettings.ts; apps/web/src/lib/server/agentConversations.ts; apps/web/src/lib/server/modelDiscoveryCache.ts; apps/web/src/lib/server/workflowGuide.ts; apps/web/src/lib/server/auth.ts; apps/web/src/lib/server/commerce.ts; apps/web/src/lib/server/personalModels.ts",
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
    queryOwner: "apps/web/src/lib/server/dataObjects/narrativeCommands.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/novel",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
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
      "apps/web/src/lib/server/dataObjects/documentCommands.ts; apps/web/src/lib/server/dataObjects/continuityCommands.ts; apps/web/src/lib/server/dataObjects/episodeRevisionCommands.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/workspaces",
      "apps/web/src/app/api/projects/[projectId]/episodes",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException, legacyException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "continuity",
    tables: ["episodeCharacterBindings"],
    commandOwner: "apps/web/src/lib/server/dataObjects/continuityCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/continuityCommands.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/continuity",
      "apps/web/src/lib/server/agent.ts",
      "apps/web/src/lib/server/workers.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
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
    tables: ["assets", "derivedAssets", "scriptEpisodeAssets", "audioBindings"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/assetCommands.ts; apps/web/src/lib/server/dataObjects/generationStateTransitions.ts; apps/web/src/lib/server/dataObjects/scriptEpisodeCommands.ts; apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/assetReconcile.ts; apps/web/src/lib/server/mediaCandidates.ts; apps/web/src/lib/server/featureCards.ts; apps/web/src/lib/server/promptGeneration.ts; apps/web/src/lib/server/workers.ts; apps/web/src/lib/server/agent.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/assetCommands.ts",
    adapters: [
      "apps/web/src/app/api/projects/[projectId]/assets",
      "apps/web/src/lib/server/agent.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [
      purgeException,
      legacyException,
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
    aggregate: "storyboards",
    tables: ["imageFlows", "storyboards", "storyboardAssets", "mediaCandidates"],
    commandOwner:
      "apps/web/src/lib/server/dataObjects/storyboardCommands.ts; apps/web/src/lib/server/dataObjects/generationStateTransitions.ts; apps/web/src/lib/server/dataObjects/scriptEpisodeCommands.ts; apps/web/src/lib/server/storyboardWrite.ts; apps/web/src/lib/server/mediaCandidates.ts; apps/web/src/lib/server/mediaMutations.ts; apps/web/src/lib/server/promptGeneration.ts; apps/web/src/lib/server/workers.ts; apps/web/src/lib/server/taskCancellationEffects.ts; apps/web/src/lib/server/agent.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/storyboardCommands.ts",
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
    queryOwner: "apps/web/src/lib/server/dataObjects/trackCommands.ts",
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
    writeExceptions: [purgeException],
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
    writeExceptions: [purgeException],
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
    writeExceptions: [purgeException],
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
    ],
    temporaryDirectWriters: [],
  },
  {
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
      "apps/web/src/lib/server/dataObjects/systemConfigCommands.ts; apps/web/src/lib/server/providerReferences.ts; apps/web/src/lib/server/defaultModels.ts; apps/web/src/lib/server/secrets.ts; apps/web/src/app/api/providers/[providerId]/test/route.ts; apps/web/src/app/api/me/providers/[providerId]/test/route.ts",
    queryOwner:
      "apps/web/src/lib/server/connectionStatus.ts; apps/web/src/lib/server/providerConfigResolution.ts",
    adapters: [
      "apps/web/src/app/api/providers",
      "apps/web/src/app/api/me/providers",
      "apps/web/src/app/api/settings/bindings/route.ts",
    ],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    /**
     * A user's own provider DECLARATION (not a credential) — see
     * docs/designs/2026-09-21-api-connections-design.md D-005/D-006.
     * `providerDefinitions.ts` is the read owner every consumer of the visible
     * definition set goes through; `systemConfigCommands.ts` owns the writes.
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
    commandOwner:
      "apps/web/src/lib/server/dataObjects/documentCommands.ts; apps/web/src/lib/server/dataObjects/episodeRevisionCommands.ts; apps/web/src/lib/server/episodeRevisionSnapshot.ts; apps/web/src/lib/server/episodeRevisionRetention.ts",
    queryOwner:
      "apps/web/src/app/api/projects/[projectId]/workspaces/[kind]/versions/route.ts; apps/web/src/lib/server/episodeRevisionSerializer.ts",
    adapters: [
      "apps/web/src/lib/server/dataObjects/documentCommands.ts",
      "apps/web/src/app/api/projects/[projectId]/episodes/[episodeId]/revisions/route.ts",
    ],
    writePolicy: "append_only",
    writeExceptions: [purgeException],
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
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
  },
  {
    aggregate: "review_annotations",
    tables: ["reviewAnnotations"],
    commandOwner: "apps/web/src/lib/server/dataObjects/reviewAnnotationCommands.ts",
    queryOwner: "apps/web/src/lib/server/dataObjects/reviewAnnotationCommands.ts",
    adapters: ["apps/web/src/app/api/projects/[projectId]/review-annotations/route.ts"],
    writePolicy: "owner_only",
    writeExceptions: [purgeException],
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
    writeExceptions: [],
    temporaryDirectWriters: [],
  },
  {
    // Unified production runs (contracts.md RUN; tables frozen in A-04).
    // E owns run/operation/event writes; G records quality evidence and H
    // records delivery timelines through their own existing aggregates — plan
    // facts stay in the documents/version_records aggregates (D).
    // production_events keeps owner_only (not append_only) solely so the E
    // owner can set the outbox `dispatchedAt` marker; the payload body itself
    // is append-only by command contract.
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
    // Append-only budget vouchers; corrections reference their original.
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
    // Model workflow definitions and operation node revisions (ON).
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
    writeExceptions: [purgeException],
    temporaryDirectWriters: [],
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
