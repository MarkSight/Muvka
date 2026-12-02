/**
 * 成片装配 / 全片合集的文案契约（设计稿 2026-10-12-成片装配入口 D-513）。
 *
 * 守护的契约：界面用到的每个字典 key 三语都有非空译文且不是 key 本身；服务端错误码、装配失败码与预检的阻断原因
 * 都登记在 `diagnosticCodeText` 并有白话；任务类型有名；术语「成片 / 合集 / 装配 / 出厂检查」在术语表登记。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSEMBLY_BLOCKERS } from "@/lib/client/deliveryAssembly";
import { DIAGNOSTIC_CODES, knownDiagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { describe, expect, it } from "vitest";
import { DICTIONARIES, type Dict, type Locale } from "./dictionaries";
import type { Glossary } from "./glossaryRules";

const LOCALES: Locale[] = ["en", "zh", "ja"];
const HERE = dirname(fileURLToPath(import.meta.url));

const UI_KEYS = [
  "taskType_delivery_assembly",
  "assemblyStatus_blocked",
  "assemblyStatus_unassembled",
  "assemblyStatus_processing",
  "assemblyStatus_succeeded",
  "assemblyStatus_stale",
  "assemblyStatus_failed",
  "assemblyAction",
  "assemblyReassemble",
  "assemblyDraftChip",
  "assemblyDraftToggle",
  "assemblyDraftNote",
  "assemblyDraftOnlyHint",
  "assemblyReasonsShow",
  "assemblyReasonsHide",
  "assemblyEpisodeLevel",
  "assemblyGoToShot",
  "assemblyDownloadSrt",
  "assemblyReleaseCheck",
  "assemblyReleasePass",
  "assemblyReleaseFail",
  "assemblyReleaseUnchecked",
  "assemblyAllAction",
  "assemblyAllSummary",
  "seriesTitle",
  "seriesIntro",
  "seriesTransitionNote",
  "seriesCreate",
  "seriesMemberUp",
  "seriesMemberDown",
  "seriesMemberRemove",
  "seriesMissingTitle",
  "seriesMissingNotReady",
  "seriesAddEpisode",
  "seriesStart",
  "seriesRetry",
  "seriesCancel",
  "seriesDelete",
  "seriesStaleHint",
] as const;

const REQUEST_CODES = [
  "assembly_blocked",
  "stale_selection",
  "series_blocked",
  "compilation_stale",
  "invalid_transition",
  "already_exists",
  "assembly_source_changed",
  "track_master_failed",
  "track_master_gate_failed",
  "timeline_stale",
  "timeline_trim_out_of_range",
  "series_true_peak_exceeded",
] as const;

const lookup = (t: Dict, key: string) => (t as unknown as Record<string, unknown>)[key];

describe("成片装配文案", () => {
  const allCodes = [...REQUEST_CODES, ...ASSEMBLY_BLOCKERS];

  it("预检阻断原因覆盖正式成片的来源、画幅、轨道和配音状态", () => {
    expect([...ASSEMBLY_BLOCKERS].sort()).toEqual(
      [
        "aspect_mismatch",
        "aspect_mixed",
        "aspect_not_deliverable",
        "dialogue_audio_missing",
        "dialogue_audio_stale",
        "dialogue_exceeds_clip",
        "no_selected_video",
        "no_tracks",
        "source_below_720p",
        "source_gate_failed",
        "source_gate_unchecked",
        "source_stale",
        "source_unverifiable",
        "track_without_shots",
      ].sort(),
    );
  });

  it.each(LOCALES)("%s：新增 key 与错误码文案齐全，且不是 key 本身", (locale) => {
    const t = DICTIONARIES[locale];
    const keys = [...UI_KEYS, ...allCodes.map((code) => `diagnosticCode_${code}`)];
    const bad = keys.filter((key) => {
      const value = lookup(t, key);
      return typeof value !== "string" || value.trim() === "" || value === key;
    });
    expect(bad).toEqual([]);
    for (const code of allCodes) {
      expect(DIAGNOSTIC_CODES, code).toContain(code);
      expect(knownDiagnosticCodeText(code, t), code).toBeTruthy();
    }
  });

  it("zh / ja 不是英文原句的回退", () => {
    const keys = [...UI_KEYS, ...allCodes.map((code) => `diagnosticCode_${code}`)];
    for (const locale of ["zh", "ja"] as const) {
      const same = keys.filter(
        (key) => lookup(DICTIONARIES[locale], key) === lookup(DICTIONARIES.en, key),
      );
      expect(same, locale).toEqual([]);
    }
  });

  it("术语表登记了成片 / 合集 / 装配 / 出厂检查", () => {
    const glossary = JSON.parse(readFileSync(join(HERE, "glossary.json"), "utf8")) as Glossary;
    const byId = new Map(glossary.terms.map((term) => [term.id, term]));
    expect(byId.get("final-cut")?.translations.zh).toBe("成片");
    expect(byId.get("compilation")?.translations.zh).toBe("合集");
    expect(byId.get("assemble")?.translations.zh).toBe("装配");
    expect(byId.get("release-check")?.translations.zh).toBe("出厂检查");
  });
});
