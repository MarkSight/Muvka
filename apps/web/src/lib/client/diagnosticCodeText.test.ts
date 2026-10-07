import { visualContinuityText } from "@/components/production/visualContinuityPresentation";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import {
  DIAGNOSTIC_CODES,
  diagnosticCodeText,
  diagnosticReasonText,
  knownDiagnosticCodeText,
} from "./diagnosticCodeText";
import { failureMessage, taskSubmissionErrorMessage } from "./taskSubmission";

const LOCALES: Locale[] = ["en", "zh", "ja"];
// 中日文字符范围；用转义写，避免客户端模块出现中文字面量。
const CJK = /[぀-ヿ㐀-鿿]/;
const HAN_ONLY = /[㐀-鿿]/;

describe("diagnosticCodeText 统一诊断码白话", () => {
  it("覆盖约定的诊断码", () => {
    for (const code of [
      "reference_capacity_insufficient",
      "too_many_references",
      "reference_count_mismatch",
      "visual_spec_unavailable",
      "prompt_concurrent_change",
      "visual_gate_confirmation_required",
      "unverifiable_attributes",
      "preserve_identity",
    ]) {
      expect(DIAGNOSTIC_CODES).toContain(code);
    }
  });

  it.each(LOCALES)("已知码在 %s 下有白话，且不是原码", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of DIAGNOSTIC_CODES) {
      const text = diagnosticCodeText(code, t);
      expect(text, code).not.toBe(code);
      expect(text, code).not.toContain("_");
      expect(text.trim(), code).not.toBe("");
    }
  });

  it("三语文案互不相同（不是三语都回退到同一句英文）", () => {
    for (const code of DIAGNOSTIC_CODES) {
      const en = diagnosticCodeText(code, DICTIONARIES.en);
      expect(diagnosticCodeText(code, DICTIONARIES.zh), code).not.toBe(en);
      expect(diagnosticCodeText(code, DICTIONARIES.ja), code).not.toBe(en);
    }
  });

  it("码带 :后缀（如 :chunkId）时按码本身翻译，后缀不进文案", () => {
    const t = DICTIONARIES.en;
    const plain = knownDiagnosticCodeText("asset_extract_unknown_source_chunk", t);
    expect(plain).not.toBeNull();
    expect(knownDiagnosticCodeText("asset_extract_unknown_source_chunk:chunk_7", t)).toBe(plain);
    expect(diagnosticReasonText("Error: asset_extract_unknown_source_chunk:chunk_7", t)).toBe(
      plain,
    );
  });

  it("未知码回退通用生成失败，不显示原码", () => {
    for (const locale of LOCALES) {
      const t = DICTIONARIES[locale];
      const text = diagnosticCodeText("some_unknown_code", t);
      expect(text).toBe(t.mediaGenerationFailed);
      expect(text).not.toContain("some_unknown_code");
    }
    expect(knownDiagnosticCodeText("some_unknown_code", DICTIONARIES.en)).toBeNull();
  });

  it("带数量参数时给出具体张数", () => {
    const text = diagnosticCodeText("too_many_references", DICTIONARIES.en, {
      referenceCount: 3,
      max: 2,
    });
    expect(text).toContain("3");
    expect(text).toContain("2");
    const mismatch = diagnosticCodeText("reference_count_mismatch", DICTIONARIES.zh, {
      referenceCount: 2,
      max: 1,
    });
    expect(mismatch).toContain("2");
    expect(mismatch).toContain("1");
  });

  it("diagnosticReasonText：原因里含已知码先映射，否则原样返回", () => {
    const t = DICTIONARIES.en;
    expect(diagnosticReasonText("Error: prompt_concurrent_change", t)).toBe(
      diagnosticCodeText("prompt_concurrent_change", t),
    );
    expect(diagnosticReasonText("Provider rejected the request.", t)).toBe(
      "Provider rejected the request.",
    );
  });

  it("failureMessage / taskSubmissionErrorMessage 委托统一映射", () => {
    const t = DICTIONARIES.zh;
    expect(failureMessage({ code: "too_many_references", referenceCount: 3, max: 2 }, t)).toBe(
      diagnosticCodeText("too_many_references", t, { referenceCount: 3, max: 2 }),
    );
    expect(taskSubmissionErrorMessage(new Error("reference_count_mismatch"), t)).toBe(
      diagnosticCodeText("reference_count_mismatch", t),
    );
  });

  it("en 下不出现中文 message，也不露出原码", () => {
    const t = DICTIONARIES.en;
    const zhMessage = failureMessage({ code: "legacy_unmapped", message: "引用过多（3 个）" }, t);
    expect(HAN_ONLY.test(zhMessage)).toBe(false);
    expect(zhMessage).not.toContain("legacy_unmapped");
    const onlyZh = failureMessage({ message: "未配置图片模型" }, t);
    expect(CJK.test(onlyZh)).toBe(false);
    expect(failureMessage({ code: "mystery_code" }, t)).toBe(t.mediaGenerationFailed);
  });

  it("F-102：en 下 `[prompt_invalid_asset_aspect] 中文` 显示英文白话，不露中文与原码", () => {
    const t = DICTIONARIES.en;
    const text = diagnosticReasonText("[prompt_invalid_asset_aspect] 提示词只剩画幅指令", t, {
      locale: "en",
    });
    expect(text).toBe(diagnosticCodeText("prompt_invalid_asset_aspect", t));
    expect(CJK.test(text)).toBe(false);
    expect(text).not.toContain("prompt_invalid_asset_aspect");
  });

  it.each([
    "required_tools_incomplete",
    "incomplete",
    "chapter_events_required",
    "stalled",
    "timeout",
  ])("F-102：残留码 %s 三语均有白话", (code) => {
    expect(DIAGNOSTIC_CODES).toContain(code);
    for (const locale of LOCALES) {
      const text = diagnosticReasonText(`[${code}] 中文原文`, DICTIONARIES[locale], { locale });
      expect(text).toBe(diagnosticCodeText(code, DICTIONARIES[locale]));
      expect(text).not.toBe(DICTIONARIES[locale].mediaGenerationFailed);
    }
  });

  it("F-102：未登记码 + 中文原文在 en / ja 下只显示通用文案，zh 下保留原文", () => {
    const raw = "[mystery_code] 某个中文原因";
    for (const locale of ["en", "ja"] as const) {
      const t = DICTIONARIES[locale];
      expect(diagnosticReasonText(raw, t, { locale })).toBe(t.mediaGenerationFailed);
    }
    expect(diagnosticReasonText(raw, DICTIONARIES.zh, { locale: "zh" })).toBe(raw);
    // 没传 locale 的旧调用保持原样返回
    expect(diagnosticReasonText(raw, DICTIONARIES.en)).toBe(raw);
    // 英文原文不受影响
    expect(
      diagnosticReasonText("[mystery_code] Something odd", DICTIONARIES.en, { locale: "en" }),
    ).toBe("[mystery_code] Something odd");
  });
});

describe("连续性卡片的 regeneration_from 白话", () => {
  it.each(LOCALES)("%s 下重新生成标签不是原始机器码", (locale) => {
    const text = visualContinuityText(DICTIONARIES[locale], "regeneration");
    expect(text).not.toBe("regeneration_from");
    expect(text).not.toContain("_");
  });
});
