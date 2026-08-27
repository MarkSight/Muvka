import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "./dictionaries";

const queueCopyKeys = [
  "queueTitle",
  "queueTabAll",
  "queueTabCompleted",
  "queueTabFailed",
  "queueEmptyAll",
  "queueEmptyCompleted",
  "queueEmptyFailed",
  "queueCancel",
  "queueRetry",
  "queueView",
  "queueLoadMore",
  "queueRetrySelected",
  "queueRetryResult",
  "batchConfirmCount",
  "batchConfirmCost",
  "batchConfirmEstimatedWait",
  "batchCostQuoted",
  "batchCostQuotedPartial",
  "batchCostUnavailable",
  "batchCostError",
  "batchWaitProject",
  "batchWaitGlobal",
  "batchWaitInsufficientData",
  "taskNotificationSuccessTitle",
  "taskNotificationSuccessBody",
  "taskNotificationFailureTitle",
  "taskNotificationFailureBody",
  "queueTitleBadge",
  "resumeRecapMessage",
  "resumeRecapOverflow",
  "resumeRecapView",
  "resumeRecapDismiss",
  "queueTabCloseHint",
  "queueServiceRestartHint",
] as const;

describe("i18n dictionaries", () => {
  it("keeps all locale key sets in parity", () => {
    const [reference, ...locales] = Object.values(DICTIONARIES).map((dict) =>
      Object.keys(dict).sort(),
    );
    for (const keys of locales) expect(keys).toEqual(reference);
  });

  it("uses the concise Chinese label for the first agent quick action", () => {
    expect(DICTIONARIES.zh.qaNext).toBe("下一步");
  });

  it("covers production table labels, shot terms, camera terms, and model-kind labels", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      expect(dict.storyboardScene).toBeTruthy();
      expect(dict.shotSize).toBeTruthy();
      expect(dict.cameraMovement).toBeTruthy();
      expect(dict.dialogue).toBeTruthy();
      expect(dict.modelKindText).toBeTruthy();
      expect(dict.shotSize_close_up).toBeTruthy();
      expect(dict.cameraMovement_push_in).toBeTruthy();
      expect(dict.refreshModels).toBeTruthy();
      expect(dict.videoProgress).toBeTruthy();
      expect(dict.providerDesc_openai_compatible).toBeTruthy();
      expect(dict.inputApiKey).toBeTruthy();
      expect(dict.inputSet).toBeTruthy();
      expect(dict.modelLabel_custom).toBeTruthy();
      expect(dict.modelLabel_default_tts).toBeTruthy();
      expect(dict.assetDescriptionLabel).toBeTruthy();
      expect(dict.assetPromptLabel).toBeTruthy();
      expect(dict.operationFailed).toBeTruthy();
      expect(dict.deleteCanvasNodesBody).toBeTruthy();
      expect(dict.deleteEpisodeBody).toBeTruthy();
      expect(dict.conversationHistory).toBeTruthy();
      expect(dict.deleteConversationConfirm).toBeTruthy();
      expect(dict.selectAllRows).toBeTruthy();
      expect(dict.searchSkills).toBeTruthy();
      expect(dict.bundledResources).toBeTruthy();
      expect(dict.saveResource).toBeTruthy();
    }
  });

  it("keeps continuity panel and submission error keys complete in all locales", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      expect(dict.continuityPanelAria).toBeTruthy();
      expect(dict.continuityLoading).toBeTruthy();
      expect(dict.continuityUnavailable).toBeTruthy();
      expect(dict.continuityPolicyInheritPreviousOutput).toBeTruthy();
      expect(dict.continuityEnforcementBlockDeterministic).toBeTruthy();
      expect(dict.continuityStatusPass).toBeTruthy();
      expect(dict.continuityStatusWarning).toBeTruthy();
      expect(dict.continuityStatusUnverifiable).toBeTruthy();
      expect(dict.continuityStatusBlocked).toBeTruthy();
      expect(dict.continuityStatusUnavailable).toBeTruthy();
      expect(dict.continuityRemediationLabel).toBeTruthy();
      expect(dict.errContinuityUnavailable).toBeTruthy();
    }
  });

  it("keeps wait-period and queue copy complete in all locales", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      for (const key of queueCopyKeys) expect(dict[key]).toBeTruthy();
    }
  });

  it("covers skill routing matrix labels across all three locales (20260706-技能路由矩阵)", () => {
    for (const dict of Object.values(DICTIONARIES)) {
      expect(dict.skillRoutesSection).toBeTruthy();
      expect(dict.skillRoutesIntro).toBeTruthy();
      expect(dict.skillRouteNew).toBeTruthy();
      expect(dict.skillRouteLadder).toBeTruthy();
      expect(dict.skillRouteSlotStylePack).toBeTruthy();
      expect(dict.skillRouteSlotWorkflowSkill).toBeTruthy();
      expect(dict.skillRouteDimArtStyle).toBeTruthy();
      expect(dict.skillRouteResetConfirm).toBeTruthy();
    }
  });

  it("keeps agent memory controls and archive states aligned across all locales", () => {
    const agentMemoryKeys = [
      "agentMemoryProjectMemory",
      "agentMemoryArchivedConversation",
      "agentMemorySearchArchive",
      "agentMemorySearchArchivePlaceholder",
      "agentMemoryArchiveResults",
      "agentMemoryReadArchive",
      "agentMemoryArchiveUnavailable",
      "agentMemoryArchiveMetadataUnavailable",
      "agentMemoryArchiveFileUnavailable",
      "agentMemoryArchiveLegacyUnavailable",
      "agentMemoryArchiveSessionUnavailable",
      "agentMemoryDecisionLog",
      "agentMemoryDecisionProvisional",
      "agentMemoryDecisionConfirmed",
      "agentMemoryDecisionRejected",
      "agentMemoryDecisionSource",
      "agentMemoryDecisionKey",
      "agentMemoryDecisionFingerprint",
      "agentMemoryDecisionEdit",
      "agentMemoryDecisionSave",
      "agentMemoryDecisionConfirm",
      "agentMemoryDecisionReject",
      "agentMemoryDecisionMerge",
      "agentMemoryDecisionKeepBoth",
      "agentMemoryDecisionConflict",
      "agentMemoryDecisionEmpty",
      "agentMemoryDecisionError",
      "agentMemoryDecisionPermissionDenied",
      "agentMemoryDecisionSourceSession",
      "agentMemoryDecisionSourceTurn",
      "agentMemoryPinMessage",
      "agentMemoryUnpinMessage",
      "agentMemoryPinnedMessages",
      "agentMemoryPinUnavailable",
      "agentMemoryDeletePin",
      "agentMemoryDeletePinConfirm",
      "agentMemoryRecallContext",
      "agentMemoryRecallTruncated",
      "agentMemoryRecallUnavailable",
      "agentMemoryRecallTruncatedCount",
      "agentMemoryRecallUnavailableCount",
      "agentMemoryPreviousPage",
      "agentMemoryNextPage",
    ] as const;

    for (const dict of Object.values(DICTIONARIES)) {
      for (const key of agentMemoryKeys) expect(dict[key]).toBeTruthy();
    }
  });

  it("keeps client UI CJK copy inside the dictionary file", () => {
    const production = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/production/page.tsx", import.meta.url)),
      "utf8",
    );
    const connectionIndicators = readFileSync(
      fileURLToPath(new URL("../../app/p/[projectId]/connectionIndicators.ts", import.meta.url)),
      "utf8",
    );
    const blockingEditor = readFileSync(
      fileURLToPath(new URL("../../components/BlockingEditor.tsx", import.meta.url)),
      "utf8",
    );

    expect(`${production}\n${connectionIndicators}\n${blockingEditor}`).not.toMatch(
      /"[^"]*[\u4e00-\u9fffぁ-んァ-ン][^"]*"|'[^']*[\u4e00-\u9fffぁ-んァ-ン][^']*'/,
    );
  });

  it("covers the blocking editor's copy across all locales (D-011, F03-003)", () => {
    const blockingKeys = [
      "blockingEmptyHint",
      "blockingAdd",
      "blockingClear",
      "blockingStageLabel",
      "blockingStageAria",
      "blockingCameraAria",
      "blockingActorAria",
      "blockingActorsCount",
      "blockingAddActor",
      "blockingActorLimitError",
      "blockingRemoveActor",
      "blockingActorDefaultLabel",
      "blockingCameraSectionTitle",
      "blockingShotSizeLabel",
      "blockingFacingLabel",
      "blockingCameraConflict",
      "deliveryEditingProjectExportAction",
      "deliveryEditingProjectExportPending",
      "deliveryEditingProjectExportUnmapped",
      "deliveryEditingProjectExportMissing",
    ] as const;
    for (const dict of Object.values(DICTIONARIES)) {
      for (const key of blockingKeys) expect(dict[key]).toBeTruthy();
    }
  });
});
