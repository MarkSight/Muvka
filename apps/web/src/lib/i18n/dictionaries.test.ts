import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "@/lib/stripComments";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "./dictionaries";
import { interpolateMessage } from "./interpolate";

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
  "queueDelete",
  "queueDeleteConfirm",
  "queueDeleteSelected",
  "queueDeleteSelectedConfirm",
  "queueDeleteResult",
  "queueSelectForRetry",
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

  it("contains no literal escape sequences such as \\xd7 in any value (F-064)", () => {
    for (const [locale, dict] of Object.entries(DICTIONARIES)) {
      for (const [key, value] of Object.entries(dict)) {
        if (typeof value !== "string") continue;
        expect(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})/.test(value), `${locale}.${key}`).toBe(false);
      }
    }
    expect(DICTIONARIES.en.blockingStageLabel).toContain("{width}×{depth}");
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
      expect(dict.providerDesc_minimax).toBeTruthy();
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
      resolve(process.cwd(), "src/app/p/[projectId]/production/page.tsx"),
      "utf8",
    );
    const connectionIndicators = readFileSync(
      resolve(process.cwd(), "src/lib/client/connectionIndicators.ts"),
      "utf8",
    );
    const connectionStatusLight = readFileSync(
      resolve(process.cwd(), "src/components/ConnectionStatusLight.tsx"),
      "utf8",
    );
    const blockingEditor = readFileSync(
      resolve(process.cwd(), "src/components/BlockingEditor.tsx"),
      "utf8",
    );
    // 这几个页面/组件在 2026-09-05-i18n全量审查修复 迁到完整 i18n：
    // 这里再出现字面量中文文案就是退回硬编码。
    const promoBatchPage = readFileSync(
      resolve(process.cwd(), "src/app/p/[projectId]/promo_batch/page.tsx"),
      "utf8",
    );
    const deliveryPage = readFileSync(
      resolve(process.cwd(), "src/app/p/[projectId]/delivery/page.tsx"),
      "utf8",
    );
    const clipPlanTable = readFileSync(
      resolve(process.cwd(), "src/components/promo/ClipPlanTable.tsx"),
      "utf8",
    );
    const promoPlanningFlow = readFileSync(
      resolve(process.cwd(), "src/components/promo/PromoPlanningFlow.tsx"),
      "utf8",
    );

    // 先剥注释再匹配：注释写中文（D-002），不该被这条断言当成硬编码文案。
    // 剥离只去注释，字符串字面量原样保留，所以「字符串里有中文」仍然会失败。
    const sources = stripComments(
      `${production}\n${connectionIndicators}\n${connectionStatusLight}\n${blockingEditor}\n${promoBatchPage}\n${deliveryPage}\n${clipPlanTable}\n${promoPlanningFlow}`,
    );

    expect(sources).not.toMatch(
      /"[^"]*[\u4e00-\u9fffぁ-んァ-ン][^"]*"|'[^']*[\u4e00-\u9fffぁ-んァ-ン][^']*'/,
    );
  });

  it("covers every shared TaskType value with a localized label in all locales", async () => {
    const { TaskType } = await import("@markartland/shared");
    for (const type of TaskType.options) {
      for (const dict of Object.values(DICTIONARIES)) {
        const label = (dict as Record<string, string>)[`taskType_${type}`];
        expect(label, `taskType_${type} missing`).toBeTruthy();
        expect(label).not.toMatch(/_/); // 必须是人读的文案，不是原始枚举值
      }
    }
    expect(DICTIONARIES.zh.taskType_creative_document_generation).toBe("创意文档生成");
    expect(DICTIONARIES.en.taskType_creative_document_generation).toBe(
      "Creative document generation",
    );
  });

  it("covers promo batch and reconciliation states beyond the shared TaskState set", () => {
    for (const state of [
      "completed",
      "completed_with_failures",
      "stopping",
      "stopped",
      "blocked",
      "waiting",
      "approved",
    ]) {
      for (const dict of Object.values(DICTIONARIES)) {
        expect((dict as Record<string, string>)[`state_${state}`], `state_${state}`).toBeTruthy();
      }
    }
    expect(DICTIONARIES.zh.state_completed_with_failures).toBe("完成（含失败）");
  });

  it("uses the corrected game promo terminology across locales", () => {
    // 片段规划 (not 配方), 阶段 (not 相), 设定集 (not 母带)
    for (const dict of Object.values(DICTIONARIES)) {
      expect((dict as Record<string, string>).promoLoopRecipeTitle).not.toMatch(/配方|recipe/i);
    }
    expect(DICTIONARIES.zh.promoLoopRecipeTitle).toBe("循环配置");
    expect(DICTIONARIES.zh.promoPhasesTitle).toBe("两阶段流水线进度");
    expect(DICTIONARIES.zh.docGamePromoWorldBible).toBe("游戏世界观设定集");
    expect(DICTIONARIES.zh.promoPlanningClipPlanNext).not.toContain("配方");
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

  // 视觉一致性闭环（docs/designs/2026-09-21-小说到连续剧视觉一致性闭环.md，
  // T-E06-F04-037）每落地一套词表就加一组带 key 的文案。下面这些用例保证：
  // 每组文案与它的 owner 保持完整、三种语言的占位符一致、
  // 长文案在三行的窄面板里仍能渲染。
  describe("visual continuity closure vocabularies (D-016/D-017, T-E06-F04-037)", () => {
    /** The seven stable admission codes of the design's 失败语义 table. */
    const designErrorCodes = [
      "ambiguous_identity",
      "reference_unavailable",
      "reference_capacity_insufficient",
      "continuity_state_conflict",
      "visual_gate_confirmation_required",
      "candidate_visual_mismatch",
      "unverifiable_legacy",
    ] as const;

    /** 与它们同期落地的 code，分别来自身份、资产策略、规划器与选择这几处 owner。 */
    const siblingErrorCodes = [
      "identity_conflict",
      "invalid_asset_type",
      "invalid_input",
      "replace_confirmation_required",
      "selected_candidate_changed",
      "visual_spec_unavailable",
      "candidate_not_found",
      "candidate_not_selectable",
      "selected_candidate_conflict",
    ] as const;

    const continuityKeyPrefixes = [
      "continuityError_",
      "continuityErrorAction_",
      "continuityStateIssue_",
      "continuityGate",
      "continuityQuality",
      "continuityStale",
      "continuityCarrier",
      "continuityMaterialRole_",
      "assetGenerationIntent",
      "assetRegenerate",
      "continuityLegacy",
      "continuityAdmission",
      "continuitySelectionProvenance_",
      "continuityCandidateCurrent",
    ] as const;

    const englishDictionary = DICTIONARIES.en as Record<string, string>;
    const localeDictionaries = Object.entries(DICTIONARIES).map(([locale, dict]) => ({
      locale,
      dict: dict as Record<string, string>,
    }));

    /** 动态名称、id 与计数必须走占位符，不得写死。 */
    const placeholderContracts: Record<string, readonly string[]> = {
      continuityError_ambiguous_identity: ["name"],
      continuityError_reference_unavailable: ["name"],
      continuityError_reference_capacity_insufficient: ["count"],
      continuityError_continuity_state_conflict: ["shot"],
      continuityError_visual_gate_confirmation_required: ["name"],
      continuityError_candidate_visual_mismatch: ["count"],
      continuityError_candidate_not_found: ["candidateId"],
      continuityError_selected_candidate_conflict: ["current", "expected"],
      continuityStaleChangedMaterials: ["count"],
      continuityCarrierCoverageSummary: ["required", "optional"],
      continuityCarrierRequiredCount: ["count"],
      continuityCarrierOptionalReduced: ["count"],
      continuityCarrierUncoveredSubject: ["name"],
      assetRegenerateReplaceConfirmBody: ["name"],
      assetRegenerateExpectedBaseline: ["candidateId"],
      continuityLegacyAffected: ["count"],
      continuityLegacyRepairDone: ["count"],
      continuityLegacyUpgradeBody: ["current", "target"],
      continuityLegacyUpgradeApply: ["target"],
      continuityLegacyUpgradeKeep: ["current"],
      continuityLegacyUpgradeDone: ["target"],
    };

    /** 长文案渲染在窄面板里：约 50 单位宽的列，最多三行。 */
    const threeLineBudget = 150;

    /** 这些前缀的 key 后缀是原始枚举值，不得泄漏进文案。 */
    const rawCodeKeyPrefixes = [
      "continuityErrorAction_",
      "continuityError_",
      "continuityStateIssue_",
      "continuityStaleReason_",
      "continuityCarrierMode_",
      "continuityCarrierReduction_",
      "continuityCarrierFrameRejection_",
      "continuityCarrierReferenceRejection_",
      "continuityMaterialRole_",
      "continuitySelectionProvenance_",
    ] as const;

    function copyOf(dict: Record<string, string>, key: string): string {
      const value = dict[key];
      if (value === undefined) throw new Error(`the ${key} dictionary key is missing`);
      return value;
    }

    function placeholderNames(value: string): string[] {
      return [...new Set([...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? ""))].sort();
    }

    function keysWithPrefix(dict: Record<string, string>, prefix: string): string[] {
      return Object.keys(dict)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .sort();
    }

    function displayWidth(value: string): number {
      let width = 0;
      const fullWidth =
        /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/u;
      for (const character of value) width += fullWidth.test(character) ? 2 : 1;
      return width;
    }

    /** 从 owner 模块读一个封闭的字面量联合，枚举一扩张这里就会失败。 */
    function readStringUnion(relativePath: string, typeName: string): string[] {
      const source = readFileSync(resolve(process.cwd(), relativePath), "utf8");
      const body = new RegExp(`export type ${typeName} =([\\s\\S]*?);`).exec(source)?.[1];
      if (!body) throw new Error(`${typeName} is not declared in ${relativePath}`);
      return [...body.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? "").sort();
    }

    function continuityKeys(): string[] {
      return Object.keys(englishDictionary)
        .filter((key) => continuityKeyPrefixes.some((prefix) => key.startsWith(prefix)))
        .sort();
    }

    it("gives every stable and sibling continuity error code a message and a remediation", async () => {
      const { CARRIER_PLAN_FAILURE_CODES } = await import("@markartland/providers");
      const selectionCodes = readStringUnion(
        "src/lib/server/mediaCandidates.ts",
        "MediaCandidateSelectionErrorCode",
      );
      const expected = [
        ...new Set([
          ...designErrorCodes,
          ...siblingErrorCodes,
          ...selectionCodes,
          ...CARRIER_PLAN_FAILURE_CODES,
        ]),
      ].sort();
      expect(expected.length).toBeGreaterThanOrEqual(16);
      for (const { locale, dict } of localeDictionaries) {
        expect(keysWithPrefix(dict, "continuityError_"), `${locale} codes`).toEqual(expected);
        expect(keysWithPrefix(dict, "continuityErrorAction_"), `${locale} codes`).toEqual(expected);
        for (const code of expected) {
          const message = dict[`continuityError_${code}`];
          const action = dict[`continuityErrorAction_${code}`];
          expect(message?.trim(), `${locale} continuityError_${code}`).toBeTruthy();
          expect(action?.trim(), `${locale} continuityErrorAction_${code}`).toBeTruthy();
        }
      }
    });

    it("covers every landed gate, staleness, carrier and material vocabulary value", async () => {
      const {
        CARRIER_REDUCTION_REASONS,
        FRAME_CARRIER_REJECTION_REASONS,
        REFERENCE_CARRIER_REJECTION_REASONS,
      } = await import("@markartland/providers");
      const {
        ContinuityAdmissionDecision,
        ContinuityAuditDeterminism,
        GenerationModeSchema,
        MaterialSemanticRoleSchema,
      } = await import("@markartland/shared");
      const generationIntents = ["initial", "preserve_identity", "replace_identity"] as const;
      const gateStatuses = readStringUnion(
        "src/lib/server/mediaCandidates.ts",
        "MediaCandidateGateStatus",
      );
      const stalenessStatuses = readStringUnion(
        "src/lib/server/continuityStaleness.ts",
        "ContinuityStalenessStatus",
      );
      const families: { prefix: string; owner: string; values: readonly string[] }[] = [
        {
          prefix: "continuityStateIssue_",
          owner: "shotContinuityValidator.ts ShotContinuityIssueCode",
          values: readStringUnion(
            "src/lib/server/shotContinuityValidator.ts",
            "ShotContinuityIssueCode",
          ),
        },
        { prefix: "continuityGate_", owner: "MediaCandidateGateStatus", values: gateStatuses },
        { prefix: "continuityGateHint_", owner: "MediaCandidateGateStatus", values: gateStatuses },
        {
          prefix: "continuityGateManual_",
          owner: "MediaCandidateManualProvenance.decision",
          values: ["approve", "reject"],
        },
        {
          prefix: "continuityStaleStatus_",
          owner: "ContinuityStalenessStatus",
          values: stalenessStatuses,
        },
        {
          prefix: "continuityStaleStatusHint_",
          owner: "ContinuityStalenessStatus",
          values: stalenessStatuses,
        },
        {
          prefix: "continuityStaleReason_",
          owner: "ContinuityStalenessReasonCode",
          values: readStringUnion(
            "src/lib/server/continuityStaleness.ts",
            "ContinuityStalenessReasonCode",
          ),
        },
        {
          prefix: "continuityStaleIntegrity_",
          owner: "ContinuityStalenessComparison.snapshotIntegrity",
          values: ["verified", "legacy_unverifiable", "snapshot_unverifiable"],
        },
        {
          prefix: "continuityCarrierMode_",
          owner: "GenerationMode",
          values: [...GenerationModeSchema.options],
        },
        {
          prefix: "continuityCarrierCoverage_",
          owner: "CarrierCoverage",
          values: ["material", "keyframe"],
        },
        {
          prefix: "continuityCarrierReduction_",
          owner: "CARRIER_REDUCTION_REASONS",
          values: [...CARRIER_REDUCTION_REASONS],
        },
        {
          prefix: "continuityCarrierFrameRejection_",
          owner: "FRAME_CARRIER_REJECTION_REASONS",
          values: [...FRAME_CARRIER_REJECTION_REASONS],
        },
        {
          prefix: "continuityCarrierReferenceRejection_",
          owner: "REFERENCE_CARRIER_REJECTION_REASONS",
          values: [...REFERENCE_CARRIER_REJECTION_REASONS],
        },
        {
          prefix: "continuityMaterialRole_",
          owner: "MaterialSemanticRole",
          values: [...MaterialSemanticRoleSchema.options],
        },
        {
          prefix: "continuitySelectionProvenance_",
          owner: "MediaCandidateSelectionProvenance",
          values: [
            "gate_pass",
            "manual_gate_decision",
            "confirmed_override",
            "legacy_unverifiable",
            "already_selected",
          ],
        },
        {
          prefix: "continuityAdmission_",
          owner: "ContinuityAdmissionDecision",
          values: [...ContinuityAdmissionDecision.options],
        },
        {
          prefix: "continuityAdmissionHint_",
          owner: "ContinuityAdmissionDecision",
          values: [...ContinuityAdmissionDecision.options],
        },
        {
          prefix: "continuityAuditDeterminism_",
          owner: "ContinuityAuditDeterminism",
          values: [...ContinuityAuditDeterminism.options],
        },
        {
          prefix: "continuityQualityFacet_",
          owner: "continuityQualityEvaluator FACETS_BY_KIND",
          values: [
            "immutableTraits",
            "signatureMarks",
            "topology",
            "anchors",
            "palette",
            "geometry",
            "scale",
            "ownership",
          ],
        },
        {
          prefix: "continuityQualityFacetStatus_",
          owner: "ContinuityFacetStatus",
          values: ["match", "mismatch", "unavailable"],
        },
        {
          prefix: "continuityQualityReason_",
          owner: "ContinuityQualityEvaluation.reasonCode",
          values: [
            "vision_model_unavailable",
            "frame_extraction_unavailable",
            "required_subjects_missing",
          ],
        },
        {
          prefix: "assetGenerationIntent_",
          owner: "AssetGenerationMode",
          values: [...generationIntents],
        },
        {
          prefix: "assetGenerationIntentHint_",
          owner: "AssetGenerationMode",
          values: [...generationIntents],
        },
      ];
      for (const { prefix, owner, values } of families) {
        const expected = [...values].sort();
        expect(expected.length, `${owner} must declare values`).toBeGreaterThan(0);
        for (const { locale, dict } of localeDictionaries) {
          expect(keysWithPrefix(dict, prefix), `${owner} (${locale})`).toEqual(expected);
          for (const value of expected) {
            expect(dict[`${prefix}${value}`]?.trim(), `${locale} ${prefix}${value}`).toBeTruthy();
          }
        }
      }
    });

    it("declares every continuity key explicitly in the en, zh and ja source blocks", () => {
      const source = readFileSync(resolve(process.cwd(), "src/lib/i18n/dictionaries.ts"), "utf8");
      const blockKeys = (startMarker: string, endMarker: string): string[] => {
        const start = source.indexOf(startMarker);
        const end = source.indexOf(endMarker, start + startMarker.length);
        if (start < 0 || end < 0) throw new Error(`cannot locate the ${startMarker} locale block`);
        return [...source.slice(start, end).matchAll(/^ {2}"?([A-Za-z_][A-Za-z0-9_.]*)"?:/gm)].map(
          (match) => match[1] ?? "",
        );
      };
      const blocks = {
        en: blockKeys("const en = {", "export type Dict = typeof en;"),
        zh: blockKeys("const zh: Dict = {", "const ja: Dict = {"),
        ja: blockKeys("const ja: Dict = {", "export const DICTIONARIES"),
      };
      const expected = Object.keys(englishDictionary);
      expect(continuityKeys().length).toBeGreaterThanOrEqual(180);
      for (const [locale, keys] of Object.entries(blocks)) {
        const declared = new Set(keys);
        // zh/ja 逐 key 写全，而不是悄悄回落到英文文案。
        expect(declared.size, `${locale} block size`).toBe(expected.length);
        expect(
          expected.filter((key) => !declared.has(key)),
          `${locale} is missing explicit copy`,
        ).toEqual([]);
      }
    });

    it("keeps placeholders identical across locales and honors the continuity placeholder contract", () => {
      for (const key of Object.keys(englishDictionary)) {
        const reference = placeholderNames(copyOf(englishDictionary, key));
        for (const { locale, dict } of localeDictionaries) {
          expect(placeholderNames(copyOf(dict, key)), `${locale} ${key}`).toEqual(reference);
        }
      }
      for (const [key, expected] of Object.entries(placeholderContracts)) {
        for (const { locale, dict } of localeDictionaries) {
          expect(placeholderNames(copyOf(dict, key)), `${locale} ${key}`).toEqual(
            [...expected].sort(),
          );
          const filled = interpolateMessage(
            copyOf(dict, key),
            Object.fromEntries(expected.map((name) => [name, "x"])),
          );
          expect(filled, `${locale} ${key} leaves a raw slot`).not.toMatch(/\{\w+\}/);
        }
      }
    });

    it("keeps continuity copy single-line, free of raw enum tokens and within the three-line budget", async () => {
      const { ContinuityAuditCode } = await import("@markartland/shared");
      // 审计结论和连续性文案渲染在同一个窄面板里；视觉闭环新加的 code
      // 与原有的「关联/文件存在性」词表一起挂在 ContinuityAuditCode 上。
      const auditLabelKeys = ContinuityAuditCode.options.map((code) => `ui_${code}`);
      for (const { locale, dict } of localeDictionaries) {
        for (const key of [...continuityKeys(), ...auditLabelKeys]) {
          const value = copyOf(dict, key);
          expect(value, `${locale} ${key}`).not.toMatch(/[\r\n]/u);
          expect(
            displayWidth(value),
            `${locale} ${key} exceeds the three-line budget`,
          ).toBeLessThanOrEqual(threeLineBudget);
          const prefix = rawCodeKeyPrefixes.find((candidate) => key.startsWith(candidate));
          const code = prefix ? key.slice(prefix.length) : "";
          if (code.includes("_")) {
            expect(value.toLowerCase(), `${locale} ${key} echoes the raw code`).not.toContain(
              code.toLowerCase(),
            );
          }
        }
      }
    });

    it("keeps continuity policy, enforcement, audit and admission vocabulary fully labelled", async () => {
      const {
        ContinuityAdmissionDecision,
        ContinuityAuditCode,
        ContinuityEnforcement,
        ContinuityPolicy,
      } = await import("@markartland/shared");
      const policyKeys: Record<string, string> = {
        manual: "continuityPolicyManual",
        none: "continuityPolicyNone",
        inherit_previous_output: "continuityPolicyInheritPreviousOutput",
      };
      const enforcementKeys: Record<string, string> = {
        off: "continuityEnforcementOff",
        warn: "continuityEnforcementWarn",
        block_deterministic: "continuityEnforcementBlockDeterministic",
      };
      for (const { locale, dict } of localeDictionaries) {
        for (const value of ContinuityPolicy.options) {
          const key = policyKeys[value];
          expect(key, `${locale} has no key mapping for policy ${value}`).toBeTruthy();
          expect(dict[key ?? ""]?.trim(), `${locale} policy ${value}`).toBeTruthy();
        }
        for (const value of ContinuityEnforcement.options) {
          const key = enforcementKeys[value];
          expect(key, `${locale} has no key mapping for enforcement ${value}`).toBeTruthy();
          expect(dict[key ?? ""]?.trim(), `${locale} enforcement ${value}`).toBeTruthy();
        }
        for (const code of ContinuityAuditCode.options) {
          expect(dict[`ui_${code}`]?.trim(), `${locale} audit ${code}`).toBeTruthy();
        }
        for (const decision of ContinuityAdmissionDecision.options) {
          expect(
            dict[`continuityAdmission_${decision}`]?.trim(),
            `${locale} ${decision}`,
          ).toBeTruthy();
          expect(
            dict[`continuityAdmissionHint_${decision}`]?.trim(),
            `${locale} ${decision} hint`,
          ).toBeTruthy();
        }
      }
    });
  });

  it("uses 采用 / Adopt / 採用 for candidate adoption wording (D-109)", () => {
    const adoptionKeys = [
      "selected",
      "useCandidate",
      "backfillCandidate",
      "backfillNoCompute",
      "visualContinuityNextPending",
      "visualContinuityNextAdopt",
      "visualContinuityNextAwaitingGate",
      "visualContinuityAdopt",
      "deliverySelected",
      "deliveryMediaPending",
      "deliverySelectFailed",
      "deliveryNoCandidate",
    ] as const;
    for (const key of adoptionKeys) {
      expect(DICTIONARIES.zh[key], `zh ${key}`).not.toContain("选用");
      expect(DICTIONARIES.zh[key], `zh ${key}`).not.toContain("已选候选");
      expect(DICTIONARIES.zh[key], `zh ${key}`).not.toContain("选定");
      expect(DICTIONARIES.zh[key], `zh ${key}`).toMatch(/采用|已采用/);
      expect(DICTIONARIES.en[key], `en ${key}`).toMatch(/Adopt|adopt/);
      expect(DICTIONARIES.ja[key], `ja ${key}`).toContain("採用");
    }
  });
});
