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
});
