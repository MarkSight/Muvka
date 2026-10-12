/**
 * 音色库 / 音效库 / 成片质量警示的文案契约（设计稿 2026-10-12-音色设计与本地音效素材库 D-410、D-422 与 §11A；
 * 2026-10-12-成片质量审计与配音架构调整 D-322、U2）。
 *
 * 守护的契约：
 *   1. 本批界面用到的每个字典 key 三语都有非空译文，且不是 key 本身；
 *   2. 服务端会展示给用户的错误码都登记在 `diagnosticCodeText` 映射里并有三语白话；
 *   3. 内置配方的 `titleKey`、21 个音效类别、6 个配乐情绪桶都有显示名（词表增删时这里立刻红）；
 *   4. 术语裁决（§11A U-V5）：voice →「音色 / ボイス」，Sound library →「音效库 / サウンドライブラリ」，
 *      `taskType_voice_binding` 由「语音绑定」改「音色绑定」，旧译法不得残留。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIAGNOSTIC_CODES, knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { BUILTIN_SOUND_RECIPES } from "@/lib/server/soundLibrary/builtinRecipes";
import { MUSIC_BUCKET_IDS, SOUND_EFFECT_CATEGORIES } from "@markartland/shared";
import { describe, expect, it } from "vitest";
import { DICTIONARIES, type Dict, type Locale } from "./dictionaries";
import type { Glossary } from "./glossaryRules";

const LOCALES: Locale[] = ["en", "zh", "ja"];
const HERE = dirname(fileURLToPath(import.meta.url));

/** 本批新增的普通界面文案 key（枚举型 key 另由下面的表派生）。 */
const UI_KEYS = [
  // 音色（D-410）
  "voiceSectionTitle",
  "voiceUnassigned",
  "voiceStatusUnbound",
  "voiceStatusBound",
  "voiceStatusLocked",
  "voiceStatusGenerating",
  "voiceStatusFailed",
  "voiceSourcePreset",
  "voiceSourceDesigned",
  "voiceSourceUploaded",
  "voiceAudition",
  "voiceDesignAction",
  "voiceUploadAction",
  "voicePickAction",
  "voiceUseThis",
  "voiceLock",
  "voiceUnlock",
  "voiceUnbind",
  "voiceChangeWarning",
  "voiceCandidatesTitle",
  "voiceCandidateRejected",
  "voiceDesignDialogTitle",
  "voiceDesignDescriptionLabel",
  "voiceDesignDescriptionHint",
  "voiceModelLabel",
  "voiceModelNone",
  "voiceDesignCountLabel",
  "voiceDesignSubmit",
  "voiceUploadDialogTitle",
  "voiceUploadFileLabel",
  "voiceUploadLimits",
  "voiceUploadTranscriptLabel",
  "voiceUploadTranscriptHint",
  "voiceUploadSpeakerLabel",
  "voiceConsentOwn",
  "voiceConsentAuthorized",
  "voiceConsentRequired",
  "voiceUploadNotice",
  "voiceUploadSubmit",
  "voicePickerTitle",
  "voicePickerEmpty",
  "voicePickerInUse",
  "voiceNarrator",
  "voiceNarratorHint",
  "voiceNarratorNotSet",
  "voiceNarratorClear",
  "voiceRosterTitle",
  "voiceRosterEmpty",
  // 音效库（D-422）
  "soundLibraryTitle",
  "soundLibraryIntro",
  "soundEntriesTitle",
  "soundEmpty",
  "soundColName",
  "soundColCategory",
  "soundColLength",
  "soundColSource",
  "soundColLicense",
  "soundColReview",
  "soundLayerAmbient",
  "soundLayerSfx",
  "soundLayerMusic",
  "soundSourceProcedural",
  "soundSourceUserRecorded",
  "soundSourceLicensed",
  "soundSourceLocalModel",
  "soundLicenseOwn",
  "soundLicenseCc0",
  "soundLicenseCcBy",
  "soundLicenseCommercial",
  "soundNoNcNotice",
  "soundReviewPending",
  "soundReviewApproved",
  "soundReviewRejected",
  "soundQaFailedChip",
  "soundAttributionLine",
  "soundRecipesTitle",
  "soundRecipesHint",
  "soundRecipeInstalled",
  "soundRecipeNotInstalled",
  "soundInstallBuiltin",
  "soundInstalling",
  "soundUploadAction",
  "soundUploadDialogTitle",
  "soundUploadFileLabel",
  "soundUploadLimits",
  "soundUploadTitleLabel",
  "soundUploadLayerLabel",
  "soundUploadCategoryLabel",
  "soundUploadLicenseLabel",
  "soundUploadAttributionLabel",
  "soundUploadSourceNoteLabel",
  "soundUploadLoopable",
  "soundUploadDeclaration",
  "soundUploadSubmit",
  "soundDelete",
  "soundDeleteConfirm",
  "soundChoicesTitle",
  "soundChoicesScenes",
  "soundChoicesMusic",
  "soundChoicesNoScenes",
  "soundChoiceAuto",
  "soundChoiceChange",
  "soundChoiceUseAuto",
  "soundChoiceMusicOff",
  "soundChoiceMusicIsOff",
  "soundChoiceBedRequired",
  "soundChoiceNoEntries",
  "soundLibraryLink",
  "cat_library",
  // 成片质量警示（D-322）与设定板确认门（U2）
  "planFindingsTitle",
  "planFindingShots",
  "planFindingEpisode",
  "sheetConfirmAction",
  "sheetConfirmedStatus",
  "sheetUnconfirmedStatus",
  "sheetNeedsReconfirmStatus",
  "sheetRevokeAction",
  "sheetUnconfirmedBlocksStoryboards",
  "diagnosticCode_keyframe_confirmation_layout",
  "diagnosticCode_keyframe_confirmation_copy",
  "diagnosticCode_keyframe_confirmation_both",
] as const;

/** 服务端会展示给用户的错误码（字典 key 约定 `diagnosticCode_<code>`）。 */
const NEW_DIAGNOSTIC_CODES = [
  "voice_no_unique_voice",
  "voice_gender_unknown",
  "voice_not_bound",
  "voice_profile_not_ready",
  "voice_profile_unavailable",
  "voice_profile_in_use",
  "voice_locked",
  "narrator_voice_missing",
  "tts_reference_clone_unsupported",
  "tts_mode_unsupported",
  "tts_instructions_unsupported",
  "tts_reference_transcript_required",
  "voice_description_invalid",
  "voice_consent_required",
  "voice_transcript_required",
  "voice_sample_too_short",
  "voice_sample_too_long",
  "voice_anchor_clipped",
  "voice_anchor_leading_silence",
  "voice_anchor_missing",
  "voice_anchor_unmeasurable",
  "storyboard_no_dialogue",
  "keyframe_confirmation_required",
  "dialogue_overflow",
  "character_sheet_unconfirmed",
  "sound_declaration_required",
  "sound_license_invalid",
  "sound_attribution_required",
  "sound_qa_failed",
  "sound_qa_unavailable",
  "invalid_category",
  "scene_bed_cannot_be_disabled",
  "file_required",
  "invalid_media_type",
  "payload_too_large",
  "invalid_relation",
  "sfx_unmapped",
  "sfx_missing",
] as const;

/** `soundAssetQa` 的判定码；`sound_qa_failed` 的 `codes` 逐条翻译。 */
const SOUND_QA_SUBCODES = [
  "format_mismatch",
  "too_short",
  "too_long",
  "not_loopable",
  "loudness_out_of_range",
  "true_peak_too_high",
  "clipping",
  "dc_offset",
  "leading_silence",
  "loop_seam_discontinuous",
] as const;

const PLAN_FINDING_CODES = [
  "dialogue_overflow",
  "speaker_not_referenced",
  "static_run",
  "no_reverse_shot",
  "text_as_content",
  "schema_incomplete",
  "script_density",
  "lighting_variant_missing",
] as const;

function lookup(t: Dict, key: string): unknown {
  return (t as unknown as Record<string, unknown>)[key];
}

function derivedKeys(): string[] {
  return [
    ...BUILTIN_SOUND_RECIPES.map((recipe) => recipe.titleKey),
    ...SOUND_EFFECT_CATEGORIES.map((id) => `soundCategory_${id}`),
    ...MUSIC_BUCKET_IDS.map((id) => `soundMusicBucket_${id}`),
    ...SOUND_QA_SUBCODES.map((code) => `soundQaCode_${code}`),
    ...PLAN_FINDING_CODES.map((code) => `planFinding_${code}`),
    ...NEW_DIAGNOSTIC_CODES.map((code) => `diagnosticCode_${code}`),
  ];
}

describe("音色库 / 音效库 / 质量警示文案", () => {
  it.each(LOCALES)("%s：每个新增 key 都有非空译文且不是 key 本身", (locale) => {
    const t = DICTIONARIES[locale];
    const keys = [...UI_KEYS, ...derivedKeys()];
    const bad = keys.filter((key) => {
      const value = lookup(t, key);
      return typeof value !== "string" || value.trim() === "" || value === key;
    });
    expect(bad).toEqual([]);
  });

  it("zh / ja 的译文不是英文原句的直接回退（带文字的 key）", () => {
    const keys = [...UI_KEYS, ...derivedKeys()].filter((key) => key !== "cat_library");
    for (const locale of ["zh", "ja"] as const) {
      const same = keys.filter(
        (key) =>
          lookup(DICTIONARIES[locale], key) === lookup(DICTIONARIES.en, key) &&
          // 译名本身与英文相同的专有词不算回退（如 CC0）。
          !/^(CC0|CC BY.*)$/.test(String(lookup(DICTIONARIES.en, key))),
      );
      expect(same, locale).toEqual([]);
    }
  });

  it.each(LOCALES)("%s：新增错误码已登记且有白话", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of NEW_DIAGNOSTIC_CODES) {
      expect(DIAGNOSTIC_CODES, code).toContain(code);
      const text = knownDiagnosticCodeText(code, t);
      expect(text, code).toBeTruthy();
      expect(text, code).not.toBe(code);
    }
  });

  it("内置配方的标题 key 覆盖全部配方，类别与情绪桶有显示名", () => {
    expect(BUILTIN_SOUND_RECIPES.length).toBeGreaterThan(0);
    for (const locale of LOCALES) {
      for (const recipe of BUILTIN_SOUND_RECIPES) {
        expect(lookup(DICTIONARIES[locale], recipe.titleKey), recipe.titleKey).toBeTruthy();
      }
    }
  });

  it("术语：zh 不再出现「语音绑定」，任务类型改为「音色绑定」", () => {
    expect(DICTIONARIES.zh.taskType_voice_binding).toBe("音色绑定");
    for (const [key, value] of Object.entries(DICTIONARIES.zh)) {
      expect(String(value), key).not.toContain("语音绑定");
    }
    for (const [key, value] of Object.entries(DICTIONARIES.ja)) {
      expect(String(value), key).not.toContain("音声バインディング");
    }
    expect(DICTIONARIES.ja.taskType_voice_binding).toContain("ボイス");
  });

  it("术语：音色与音效库在术语表登记为已裁决", () => {
    const glossary = JSON.parse(readFileSync(join(HERE, "glossary.json"), "utf8")) as Glossary;
    const voice = glossary.terms.find((term) => term.id === "voice");
    const library = glossary.terms.find((term) => term.id === "sound-library");
    expect(voice?.status).toBe("decided");
    expect(voice?.translations).toMatchObject({ zh: "音色", ja: "ボイス" });
    expect(library?.status).toBe("decided");
    expect(library?.translations).toMatchObject({ zh: "音效库", ja: "サウンドライブラリ" });
  });

  it("被取代的旧语音绑定入口文案已删除", () => {
    for (const locale of LOCALES) {
      expect(lookup(DICTIONARIES[locale], "legacyToolVoiceBinding")).toBeUndefined();
    }
  });
});
