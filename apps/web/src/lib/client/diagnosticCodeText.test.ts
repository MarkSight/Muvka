import { visualContinuityText } from "@/components/production/visualContinuityPresentation";
import { DICTIONARIES, type Locale } from "@/lib/i18n/dictionaries";
import { describe, expect, it } from "vitest";
import {
  DIAGNOSTIC_CODES,
  diagnosticCodeText,
  diagnosticGateStatusText,
  diagnosticReasonDetailsText,
  diagnosticReasonText,
  findDiagnosticCode,
  knownDiagnosticCodeText,
} from "./diagnosticCodeText";
import { failureMessage, taskSubmissionErrorMessage } from "./taskSubmission";

const LOCALES: Locale[] = ["en", "zh", "ja"];
// 中日文字符范围；用转义写，避免客户端模块出现中文字面量。
const CJK = /[぀-ヿ㐀-鿿]/;
const HAN_ONLY = /[㐀-鿿]/;

// 回归：docs/fixlog/2026-10-16-漫剧全流程故障修复.md（F11）。
const WORKFLOW_FAILURE_CODES = [
  "output_limit",
  "invalid_output",
  "tool_contract_error",
  "billing_request_completed",
  "billing_request_pending",
  "export_candidate_stale",
  "export_candidate_draft",
  "export_delivery_gate_failed",
  "remote_generation_failed",
  "provider_rejected",
  "submission_unknown",
  "skeleton_source_locked",
  "tts_line_duration_unreadable",
  "image_inline_invalid",
  "image_result_pending",
];

describe("regression: 全流程错误在提交和任务原因中均有可行动解释（2026-10-16）", () => {
  it.each(LOCALES)("%s 下已受理外层码优先于内层未送达码及旧文本规则", (locale) => {
    const t = DICTIONARIES[locale];
    for (const prefix of [
      "image_result_pending:",
      "[image_result_pending]",
      "Error: image_result_pending:",
    ]) {
      const reason = `${prefix} [comfy_submission_not_delivered] Cannot connect to generation service; remote job job_42; local result storage/images/one.png`;
      expect(findDiagnosticCode(reason)).toBe("image_result_pending");
      const expected = diagnosticCodeText("image_result_pending", t);
      expect(diagnosticReasonText(reason, t, { locale })).toBe(expected);
      expect(taskSubmissionErrorMessage(new Error(reason), t)).toBe(expected);
    }
  });

  it.each(LOCALES)("%s 下两条通道展示同一解释，覆盖真实失败与修复新增码", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of WORKFLOW_FAILURE_CODES) {
      const submitted = taskSubmissionErrorMessage(new Error(code), t);
      const reason = diagnosticReasonText(code, t, { locale });
      expect(submitted, code).not.toBe(t.mediaGenerationFailed);
      expect(reason, code).toBe(submitted);
      expect(reason, code).not.toContain(code);
    }
  });

  it.each(LOCALES)("%s 下未知机器码使用通用解释，自由原文仍保持可读", (locale) => {
    const t = DICTIONARIES[locale];
    for (const reason of [
      "future_workflow_failure",
      "future_workflow_failure:object_42",
      "Error: future_workflow_failure",
      "[future_workflow_failure] details",
    ]) {
      expect(diagnosticReasonText(reason, t, { locale })).toBe(t.mediaGenerationFailed);
    }
    expect(diagnosticReasonText("Provider rejected the request. Retry later.", t, { locale })).toBe(
      "Provider rejected the request. Retry later.",
    );
  });
});

describe("diagnosticCodeText 统一诊断码白话", () => {
  it("覆盖约定的诊断码", () => {
    for (const code of [
      "reference_capacity_insufficient",
      "reference_mode_not_declared",
      "too_many_references",
      "reference_count_mismatch",
      "visual_spec_unavailable",
      "prompt_concurrent_change",
      "visual_gate_confirmation_required",
      "unverifiable_attributes",
      "preserve_identity",
      "url_invalid",
      "url_forbidden",
      "redirect_cross_origin_blocked",
      "redirect_limit",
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

  it("出站跨源重定向拒绝码三语都给可行动指引（D-1507）", () => {
    expect(DIAGNOSTIC_CODES).toContain("redirect_cross_origin_blocked");
    const en = diagnosticCodeText("redirect_cross_origin_blocked", DICTIONARIES.en);
    const zh = diagnosticCodeText("redirect_cross_origin_blocked", DICTIONARIES.zh);
    const ja = diagnosticCodeText("redirect_cross_origin_blocked", DICTIONARIES.ja);
    expect(en).toMatch(/final download address/);
    expect(zh).toMatch(/最终下载地址/);
    expect(ja).toMatch(/ダウンロードアドレス/);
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
    // 路由 409 失败体（图片参考容量准入 D-002/D-006）：按码给出「换模型」的可行动白话。
    expect(
      failureMessage({ code: "reference_mode_not_declared", referenceCount: 1, max: 0 }, t),
    ).toBe(diagnosticCodeText("reference_mode_not_declared", t));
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

  it("F-102：未知方括号码摘要在三语下均回退通用说明，自由原文不受影响", () => {
    const raw = "[mystery_code] 某个中文原因";
    for (const locale of ["en", "ja"] as const) {
      const t = DICTIONARIES[locale];
      expect(diagnosticReasonText(raw, t, { locale })).toBe(t.mediaGenerationFailed);
    }
    expect(diagnosticReasonText(raw, DICTIONARIES.zh, { locale: "zh" })).toBe(
      DICTIONARIES.zh.mediaGenerationFailed,
    );
    expect(diagnosticReasonText(raw, DICTIONARIES.en)).toBe(DICTIONARIES.en.mediaGenerationFailed);
    // F-140：方括号开头的英文原文同样不当文案展示（原文留在详情里），不再原样返回
    expect(
      diagnosticReasonText("[mystery_code] Something odd", DICTIONARIES.en, { locale: "en" }),
    ).toBe(DICTIONARIES.en.mediaGenerationFailed);
    // 不带方括号的英文自由文本仍原样返回
    expect(diagnosticReasonText("Something odd", DICTIONARIES.en, { locale: "en" })).toBe(
      "Something odd",
    );
  });
});

describe("连续性卡片的 regeneration_from 白话", () => {
  it.each(LOCALES)("%s 下重新生成标签不是原始机器码", (locale) => {
    const text = visualContinuityText(DICTIONARIES[locale], "regeneration");
    expect(text).not.toBe("regeneration_from");
    expect(text).not.toContain("_");
  });
});

describe("容量不足两种原因分开文案", () => {
  const MISSING = "video_keyframe_approval_required";

  it.each(LOCALES)("%s 下缺关键帧与超容量映射到不同白话", (locale) => {
    const t = DICTIONARIES[locale];
    const missing = diagnosticReasonText(MISSING, t, { locale });
    const over = diagnosticReasonText("reference_capacity_insufficient", t, { locale });
    expect(missing).not.toBe(over);
    expect(missing).not.toContain("reference_capacity_insufficient");
    expect(over).toBe(diagnosticCodeText("reference_capacity_insufficient", t));
    expect(
      knownDiagnosticCodeText("reference_capacity_insufficient", t, {
        detail: "[frameRejection=no_gate_passed_keyframe]",
      }),
    ).toBe(missing);
  });

  it("缺关键帧文案指向分镜表采用并批准分镜图", () => {
    const text = diagnosticReasonText(MISSING, DICTIONARIES.en);
    expect(text.toLowerCase()).toContain("keyframe");
    expect(text.toLowerCase()).toContain("approve");
  });

  it("同一原因的其他细节仍显示超容量文案", () => {
    const t = DICTIONARIES.en;
    expect(
      diagnosticReasonText("reference_capacity_insufficient:too many refs for profile", t),
    ).toBe(diagnosticCodeText("reference_capacity_insufficient", t));
  });

  // 2026-10-12 图片参考容量准入（docs/designs/2026-10-12-图片参考容量准入.md D-005 / D-006）：
  // 图片 worker 的载体规划失败原因现在带 `[referenceRejection=… frameRejection=…]`。
  // 同一个码的第三种成因（模型没有参考位）必须说成「换模型」，不能被「缺关键帧」那句吃掉。
  const NO_REFERENCE_MODE =
    "reference_capacity_insufficient:the required reference closure cannot be carried by this profile and no qualified keyframe carrier exists [referenceRejection=reference_mode_not_declared frameRejection=no_gate_passed_keyframe]";

  it.each(LOCALES)("%s 下模型没有参考位映射到独立的换模型文案", (locale) => {
    const t = DICTIONARIES[locale];
    const shown = diagnosticReasonText(NO_REFERENCE_MODE, t, { locale });
    expect(shown).toBe(diagnosticCodeText("reference_mode_not_declared", t));
    expect(shown).not.toBe(diagnosticReasonText(MISSING, t, { locale }));
    expect(shown).not.toContain("reference_mode_not_declared");
  });

  // 回归：docs/fixlog/2026-10-20-video-approved-keyframe.md。
  it.each(LOCALES)("regression: %s 缺少拒绝详情不能推断未批准（2026-10-20）", (locale) => {
    const t = DICTIONARIES[locale];
    const raw =
      "reference_capacity_insufficient:the required reference closure cannot be carried by this profile and no qualified keyframe carrier exists";
    expect(diagnosticReasonText(raw, t, { locale })).toBe(
      diagnosticCodeText("reference_capacity_insufficient", t),
    );
  });

  it.each(LOCALES)("regression: %s 显式缺关键帧原因仍要求批准（2026-10-20）", (locale) => {
    const t = DICTIONARIES[locale];
    expect(
      diagnosticReasonText(
        "reference_capacity_insufficient:carrier rejected [frameRejection=no_gate_passed_keyframe]",
        t,
        { locale },
      ),
    ).toBe(t.diagnosticCode_reference_capacity_missing_keyframe);
  });
});

describe("asset_visual_spec_invalid / asset_row_invalid 白话", () => {
  it.each(LOCALES)("%s 下带字段路径后缀的码显示白话与本地化字段名，不露原码与路径", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of ["asset_visual_spec_invalid", "asset_row_invalid"]) {
      const plain = knownDiagnosticCodeText(code, t);
      expect(plain, code).not.toBeNull();
      const raw = `${code}:visualSpec.defaultTimeOfDay`;
      const shown = diagnosticReasonText(raw, t, { locale });
      expect(shown).toContain(plain);
      expect(shown).toContain(t.diagnosticAssetField_defaultTimeOfDay);
      expect(shown).not.toContain("defaultTimeOfDay");
      expect(shown).not.toContain("visualSpec");
      expect(shown).not.toContain(code);
    }
  });

  it("en：max 约束写成最多 64 条、当前 80 条", () => {
    const t = DICTIONARIES.en;
    const shown = diagnosticReasonText(
      "asset_visual_spec_invalid:visualSpec.immutableTraits(max 64, got 80)",
      t,
      { locale: "en" },
    );
    expect(shown).toContain(t.diagnosticAssetField_immutableTraits);
    expect(shown).toContain("at most 64 items, currently 80");
    expect(shown).not.toContain("max 64");
  });

  it("zh：约束本地化为最多 64 条，当前 80 条，且无英文枚举", () => {
    const t = DICTIONARIES.zh;
    const shown = diagnosticReasonText(
      "asset_visual_spec_invalid:visualSpec.immutableTraits(max 64, got 80),visualSpec.defaultTimeOfDay",
      t,
      { locale: "zh" },
    );
    expect(shown).toContain("最多 64 条，当前 80 条");
    expect(shown).toContain(t.diagnosticAssetField_defaultTimeOfDay);
    expect(shown).not.toMatch(/[A-Za-z]{3,}/);
  });

  it("下标路径回到字段名，未知字段原样显示路径", () => {
    const t = DICTIONARIES.en;
    const indexed = diagnosticReasonText(
      "asset_visual_spec_invalid:visualSpec.immutableTraits.0(min 1, got 0)",
      t,
      { locale: "en" },
    );
    expect(indexed).toContain(t.diagnosticAssetField_immutableTraits);
    expect(indexed).not.toContain("immutableTraits");
    const unknown = diagnosticReasonText("asset_row_invalid:weirdField.sub", t, { locale: "en" });
    expect(unknown).toContain("weirdField.sub");
  });
});

describe("llm_output_json_invalid 与 page_visual_gate_confirmation", () => {
  it.each(LOCALES)("%s：两个新码登记且有白话", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of ["llm_output_json_invalid", "page_visual_gate_confirmation"]) {
      expect(DIAGNOSTIC_CODES).toContain(code);
      const text = diagnosticReasonText(code, t, { locale });
      expect(text, code).not.toBe(code);
      expect(text, code).not.toContain("_");
    }
  });

  it("en 文案：模型返回的格式不对，可以重试", () => {
    expect(diagnosticCodeText("llm_output_json_invalid", DICTIONARIES.en).toLowerCase()).toContain(
      "try again",
    );
  });
});

describe("交付墙门禁状态词白话", () => {
  it.each(LOCALES)(
    "%s：current / stale / unchecked / manual / fail 都有白话且互不相同",
    (locale) => {
      const t = DICTIONARIES[locale];
      const words = ["current", "stale", "unchecked", "manual", "fail"].map((status) =>
        diagnosticGateStatusText(status, t),
      );
      for (const [index, word] of words.entries()) {
        expect(word.trim()).not.toBe("");
        expect(["current", "stale", "unchecked", "manual", "fail"]).not.toContain(word);
        expect(words.indexOf(word), String(index)).toBe(index);
      }
      if (locale === "zh") for (const word of words) expect(word).not.toMatch(/[A-Za-z]/);
    },
  );

  it("未知状态词原样返回", () => {
    expect(diagnosticGateStatusText("weird", DICTIONARIES.en)).toBe("weird");
  });
});

describe("交付墙质量门理由码白话", () => {
  it.each(LOCALES)("%s：三个理由码换成白话，不露原码", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of [
      "frame_extraction_unavailable",
      "vision_model_unavailable",
      "candidate_strip_manual_keyframe_approval",
    ]) {
      expect(DIAGNOSTIC_CODES).toContain(code);
      const text = diagnosticReasonText(code, t, { locale });
      expect(text, code).not.toBe(code);
      expect(text, code).not.toContain("_");
    }
  });
});

describe("F-140 任务页失败原因白话（真实失败原因原文）", () => {
  // 原文取自证据库 tasks.failure_reason 的真实形态。
  const REAL: Array<{ reason: string; code: string }> = [
    { reason: "identity_conflict", code: "identity_conflict" },
    {
      reason: "minimax_h3_basic_wide_shot_requires_first_frame",
      code: "minimax_h3_basic_wide_shot_requires_first_frame",
    },
    {
      reason: "video_track_start_transition_failed:invalid_transition",
      code: "video_track_start_transition_failed",
    },
    {
      reason:
        "[prompt_dialogue_leak] 分镜提示词包含对白或字幕正文。; will not retry (0/2); next action: 刷新对象及关联依赖后重试",
      code: "prompt_dialogue_leak",
    },
    {
      reason:
        "[prompt_changed] 提示词已在其他位置更新，本次生成结果未覆盖。; will not retry (0/0); next action: 刷新对象及关联依赖后重试",
      code: "prompt_changed",
    },
    {
      reason:
        "[provider_error] Failed after 3 attempts. Last error: AI_APICallError: Cannot connect to API: Connect Timeout Error (attempted address: 192.0.2.10:8400, timeout: 10000ms); will not retry (2/2); next action: retry_same_step",
      code: "provider_error",
    },
    {
      // 2026-10-09 真实事故：LM Studio 占位模型名不在服务上，批量生成 9 任务全灭。
      reason:
        "[provider_error] unknown model 'local-model'; available: ['deepseek-v4-flash', 'Qwen3.8-27B-FP8']; will not retry (2/2); next action: retry_same_step",
      code: "provider_error",
    },
  ];

  it.each(LOCALES)("%s：每个真实原因都换成白话，不露原码、原始英文与方括号", (locale) => {
    const t = DICTIONARIES[locale];
    for (const { reason, code } of REAL) {
      const text = diagnosticReasonText(reason, t, { locale });
      expect(DIAGNOSTIC_CODES, code).toContain(code);
      expect(text, reason).not.toBe(t.mediaGenerationFailed);
      expect(text, reason).not.toContain(code);
      expect(text, reason).not.toContain("[");
      expect(text, reason).not.toContain("_");
      expect(text, reason).not.toContain("will not retry");
    }
  });

  it("[prompt_dialogue_leak] 在 en 与 zh 下白话一致映射（同一词条，语言各自）", () => {
    const reason = REAL[3]?.reason ?? "";
    const en = diagnosticReasonText(reason, DICTIONARIES.en, { locale: "en" });
    const zh = diagnosticReasonText(reason, DICTIONARIES.zh, { locale: "zh" });
    expect(en).toBe(diagnosticCodeText("prompt_dialogue_leak", DICTIONARIES.en));
    expect(zh).toBe(diagnosticCodeText("prompt_dialogue_leak", DICTIONARIES.zh));
    expect(CJK.test(en)).toBe(false);
  });

  it("provider_error 按细节分叉：上下文超长与连接失败各有白话", () => {
    const t = DICTIONARIES.en;
    const context = diagnosticReasonText(
      "[provider_error] This model's maximum context length is 262144 tokens. However, you requested 262144 output tokens",
      t,
    );
    const connect = diagnosticReasonText(
      "[provider_error] Failed after 3 attempts. Last error: Cannot connect to API: Connect Timeout Error",
      t,
    );
    const plain = diagnosticReasonText("[provider_error] Failed after 3 attempts.", t);
    expect(new Set([context, connect, plain]).size).toBe(3);
    expect(context.toLowerCase()).toContain("long");
  });

  it("provider_error 里只回「上下文超长」的 400 也给输入超长白话（2026-11 历史失败行）", () => {
    // 真实失败行：网关只回一句 Input is too long，服务端当时没认出容量错误，落成了 provider_error。
    const reason =
      "[provider_error] [code=context_length_exceeded] Input is too long: the request exceeds the model's token context limit. Compact the conversation and retry. If compaction also exceeds the limit, shorten the history or start a new session.; will not retry (0/0); next action: stop";
    for (const locale of LOCALES) {
      const t = DICTIONARIES[locale];
      const text = diagnosticReasonText(reason, t, { locale });
      const generic = diagnosticCodeText("provider_error", t);
      expect(text, locale).not.toBe(generic);
      expect(text, locale).not.toBe(t.mediaGenerationFailed);
      expect(text, locale).not.toContain("context_length_exceeded");
      expect(text, locale).not.toContain("will not retry");
    }
    // 白话要指向「缩短输入 / 换更长上下文的模型」，而不是「稍后再试或换一个模型」。
    expect(diagnosticReasonText(reason, DICTIONARIES.en, { locale: "en" }).toLowerCase()).toMatch(
      /shorten|longer context/,
    );
  });

  it("provider_error 细分：模型名不在连接上时给可行动白话，而不是「稍后再试」（2026-10-09）", () => {
    // fixlog：docs/fixlog/2026-10-09-批量生成提示词模型回落与工作流选档.md
    const reason = REAL[6]?.reason ?? "";
    expect(reason).toContain("unknown model");
    for (const locale of LOCALES) {
      const t = DICTIONARIES[locale];
      const text = diagnosticReasonText(reason, t, { locale });
      // 与通用句区分开：这句的成因是「模型名不存在」，重试和换时间都没用，必须改选模型。
      expect(text, locale).not.toBe(t.diagnosticCode_provider_error);
      expect(text, locale).toBe(diagnosticCodeText("provider_error", t, { detail: reason }));
      expect(text, locale).not.toContain("local-model");
      expect(text, locale).not.toContain("will not retry");
    }
  });

  it.each(LOCALES)("%s：无码自由文本原因有白话（流停滞 / 缺视频提示词 / 缺参考图）", (locale) => {
    const t = DICTIONARIES[locale];
    const idle = diagnosticReasonText("LLM stream idle for 120000ms with no output activity", t, {
      locale,
    });
    const noPrompt = diagnosticReasonText(
      "Track has no video prompt — generate the prompt first",
      t,
      { locale },
    );
    const refs = diagnosticReasonText(
      "This workflow needs 2 reference images, but 1 was provided. Attach the missing reference images.",
      t,
      { locale },
    );
    const refsZero = diagnosticReasonText(
      "This workflow needs 1 reference image, but 0 were provided. Attach the missing reference image.",
      t,
      { locale },
    );
    expect(new Set([idle, noPrompt, refs]).size).toBe(3);
    expect(idle).not.toContain("120000");
    expect(idle).not.toMatch(/LLM stream idle/);
    expect(noPrompt).not.toContain("—");
    expect(refs).toContain("2");
    expect(refs).toContain("1");
    expect(refsZero).toContain("0");
    if (locale !== "en") expect(refs).not.toMatch(/This workflow needs/);
  });

  it("[timeout] 带流停滞原文走同一白话，不露方括号码", () => {
    const text = diagnosticReasonText(
      "[timeout] LLM stream idle for 120000ms with no output activity; will not retry (0/0); next action: retry_same_step",
      DICTIONARIES.en,
    );
    expect(text).not.toContain("[");
    expect(text).not.toContain("120000");
  });

  it.each(LOCALES)("%s：以 [ 开头且无词条的旧数据显示通用白话", (locale) => {
    const t = DICTIONARIES[locale];
    expect(diagnosticReasonText("[mystery_code] Something odd", t, { locale })).toBe(
      t.mediaGenerationFailed,
    );
    expect(diagnosticReasonText("[", t, { locale })).toBe(t.mediaGenerationFailed);
  });

  it("Failed to parse JSON 旧数据映射为不可读格式的白话", () => {
    const t = DICTIONARIES.en;
    expect(
      diagnosticReasonText(
        "Failed to parse JSON: Unexpected non-whitespace character after JSON at position 2 (line 1 column 3)",
        t,
      ),
    ).toBe(diagnosticCodeText("llm_output_json_invalid", t));
  });

  // 真实失败原文取自 .tmp/evidence-r4 的 tasks.failure_reason（F-140 / D-140 余项）。
  const REAL_OUT_OF_RANGE = "out_of_range:target duration is outside the selected profile";
  const REAL_NO_WORKFLOW =
    "No ComfyUI image workflow registered. Add an API-format workflow in Settings → ComfyUI first.";
  const REAL_NO_OUTLINE_JSON = "chapter outline response contained no JSON array";
  // 服务端 comfyClient 写入的中文连接失败原文，含内网地址与 Tailscale 提示。
  const REAL_CONNECT_ZH =
    "无法连接到生成服务（ComfyUI http://192.0.2.10:8191）：请检查服务是否在线、网络/Tailscale 连接是否正常，然后重试。";

  it.each(LOCALES)("%s：三条真实原文都映射为白话，不露原码与英文原文", (locale) => {
    const t = DICTIONARIES[locale];
    for (const raw of [REAL_OUT_OF_RANGE, REAL_NO_WORKFLOW, REAL_NO_OUTLINE_JSON]) {
      const text = diagnosticReasonText(raw, t, { locale });
      expect(text, raw).not.toBe(raw);
      expect(text, raw).not.toBe(t.mediaGenerationFailed);
      expect(text, raw).not.toContain("out_of_range");
      expect(text, raw).not.toMatch(/No ComfyUI|no JSON array|target duration/);
    }
    expect(diagnosticReasonText(REAL_NO_OUTLINE_JSON, t, { locale })).toBe(
      diagnosticCodeText("llm_output_json_invalid", t),
    );
    if (locale !== "en") {
      expect(diagnosticReasonText(REAL_OUT_OF_RANGE, t, { locale })).not.toMatch(/[a-z]{4}/);
    }
  });

  it.each(LOCALES)("%s：中文连接失败原文映射为同一条通用白话，可见文字不含地址", (locale) => {
    const t = DICTIONARIES[locale];
    const text = diagnosticReasonText(REAL_CONNECT_ZH, t, { locale });
    expect(text).not.toMatch(/http:\/\/|Tailscale|\d+\.\d+\.\d+\.\d+/);
    expect(text).not.toBe(REAL_CONNECT_ZH);
    expect(text).not.toBe(t.mediaGenerationFailed);
    expect(diagnosticReasonText(REAL_CONNECT_ZH, DICTIONARIES[locale], { locale })).toBe(
      diagnosticReasonText(REAL_CONNECT_ZH, t),
    );
  });

  it("三种语言的连接失败白话互不相同", () => {
    const [en, zh, ja] = LOCALES.map((locale) =>
      diagnosticReasonText(REAL_CONNECT_ZH, DICTIONARIES[locale], { locale }),
    );
    expect(new Set([en, zh, ja]).size).toBe(3);
  });
});

describe("2026-10-07 成片缺陷修复新增错误码白话", () => {
  it.each(LOCALES)(
    "%s：video_prompt_needs_regeneration 与 storyboard_ref_tier_not_allowed 有白话",
    (locale) => {
      const t = DICTIONARIES[locale];
      for (const code of ["video_prompt_needs_regeneration", "storyboard_ref_tier_not_allowed"]) {
        expect(DIAGNOSTIC_CODES, code).toContain(code);
        const text = diagnosticReasonText(code, t, { locale });
        expect(text, code).not.toBe(code);
        expect(text, code).not.toContain("_");
      }
    },
  );

  it("video_prompt_needs_regeneration 的白话指向「先重新生成提示词」", () => {
    const text = diagnosticReasonText("video_prompt_needs_regeneration", DICTIONARIES.en, {
      locale: "en",
    });
    expect(text.toLowerCase()).toContain("regenerate the prompt");
  });
});

// 对应 docs/fixlog/2026-10-11-model-input-capacity-guard.md：LLM 执行层的失败原因落到任务行后，
// 之前是英文技术长句（截图里那条「The model context cannot be recovered…」），这里钉住它的三语白话。
describe("LLM 执行失败码白话（2026-10-11）", () => {
  const CAPACITY =
    "[deterministic_input_error] The model rejected this request because the 262144-token context window cannot hold it: the provider reports at least 196609 input tokens, and the requested output budget fills the rest. Reducing the output budget cannot fix this, so it was not retried again (1/3 recoveries used) and nothing was saved. Set a smaller per-call output limit for this model in Settings → Model Connections, or shorten the source before generating again.";
  const WINDOW_FULL =
    "[deterministic_input_error] The request needs the whole 262144-token context window for its input: the provider reports at least 262144 input tokens, leaving no room for output. Reducing the output budget cannot fix this, so it was not retried again (0/3 recoveries used) and nothing was saved. Set a smaller per-call output limit for this model in Settings → Model Connections, or shorten the source before generating again.";
  const BUDGET =
    "[budget_exhausted] Isolated skill output budget exceeded: 300000/262144 tokens.; will not retry (0/0); next action: stop";
  const AUTH = "[provider_error] 401 invalid api key; will not retry (0/0); next action: stop";
  const MODEL_MISSING = "[provider_error] unknown model: local-model; will not retry (0/0)";

  it("两个新码已登记", () => {
    for (const code of ["deterministic_input_error", "budget_exhausted"]) {
      expect(DIAGNOSTIC_CODES, code).toContain(code);
    }
  });

  it.each(LOCALES)("%s：容量拒绝给「这一份放不进模型」的白话，不露英文原文与码", (locale) => {
    const t = DICTIONARIES[locale];
    for (const reason of [CAPACITY, WINDOW_FULL]) {
      const text = diagnosticReasonText(reason, t, { locale });
      expect(text, locale).not.toBe(t.mediaGenerationFailed);
      expect(text, locale).not.toContain("_");
      expect(text, locale).not.toContain("deterministic_input_error");
      expect(text, locale).not.toMatch(/context window cannot hold it/);
      expect(text, locale).not.toMatch(/recoveries used/);
      // 数字留在白话里：用户要知道窗口多大、报告输入多少。
      expect(text, locale).toContain("262144");
    }
    expect(diagnosticReasonText(CAPACITY, t, { locale })).toContain("196609");
    // 成因分叉：窗口被输入占满与输出预算占满不是同一句话。
    expect(diagnosticReasonText(CAPACITY, t, { locale })).not.toBe(
      diagnosticReasonText(WINDOW_FULL, t, { locale }),
    );
  });

  const UNCOUNTED =
    "[deterministic_input_error] The provider rejected this request because it exceeds the model's token context limit, and reported no window or input count. Reducing the output budget cannot fix this, so it was not retried again (0/3 recoveries used) and nothing was saved. Set a smaller per-call output limit for this model in Settings → Model Connections, or shorten the source before generating again.";

  it.each(LOCALES)("%s：不报数字的容量拒绝给「超出模型一次能读的长度」而非留花括号", (locale) => {
    const t = DICTIONARIES[locale];
    const text = diagnosticReasonText(UNCOUNTED, t, { locale });
    expect(text, locale).not.toBe(t.mediaGenerationFailed);
    expect(text, locale).not.toContain("deterministic_input_error");
    expect(text, locale).not.toContain("recoveries used");
    // 没有数字可填，文案里不能留下未替换的占位符。
    expect(text, locale).not.toMatch(/\{(?:input|window)\}/);
    // 与「带数字的容量拒绝」不是同一句：后者要报具体窗口。
    expect(text, locale).not.toBe(diagnosticReasonText(CAPACITY, t, { locale }));
  });

  it.each(LOCALES)("%s：预算耗尽给「这次生成用完了额度」的白话", (locale) => {
    const t = DICTIONARIES[locale];
    const text = diagnosticReasonText(BUDGET, t, { locale });
    expect(text, locale).not.toBe(t.mediaGenerationFailed);
    expect(text, locale).not.toContain("budget_exhausted");
    expect(text, locale).not.toMatch(/output budget exceeded/);
    expect(text, locale).not.toContain("will not retry");
  });

  it("容量拒绝的白话指路「模型设置里的单次输出上限」", () => {
    const text = diagnosticReasonText(CAPACITY, DICTIONARIES.en, { locale: "en" });
    expect(text.toLowerCase()).toMatch(/output limit|shorter/);
    const zh = diagnosticReasonText(CAPACITY, DICTIONARIES.zh, { locale: "zh" });
    expect(zh).toMatch(/输出|精简|缩短/);
  });

  it.each(LOCALES)("%s：401 与模型名不存在各走一条可行动白话，不再说「稍后再试」", (locale) => {
    const t = DICTIONARIES[locale];
    const auth = diagnosticReasonText(AUTH, t, { locale });
    const missing = diagnosticReasonText(MODEL_MISSING, t, { locale });
    const generic = diagnosticCodeText("provider_error", t);
    expect(auth, locale).not.toBe(generic);
    expect(missing, locale).not.toBe(generic);
    expect(auth, locale).not.toBe(missing);
    expect(auth, locale).not.toContain("invalid api key");
    expect(missing, locale).not.toContain("local-model");
    expect(missing, locale).not.toContain("will not retry");
    expect(auth, locale).not.toContain("will not retry");
  });

  it("401 的白话指向密钥或权限，模型名不存在的白话指向改选模型", () => {
    const auth = diagnosticReasonText(AUTH, DICTIONARIES.en, { locale: "en" }).toLowerCase();
    expect(auth).toMatch(/key|permission|credential|access/);
    const missing = diagnosticReasonText(MODEL_MISSING, DICTIONARIES.en, {
      locale: "en",
    }).toLowerCase();
    expect(missing).toMatch(/model/);
  });
});

describe("D-213 ComfyUI 提交失败码白话", () => {
  const CODES = [
    "comfy_submission_not_delivered",
    "comfy_submission_reconciling",
    "comfy_submission_unconfirmed",
    "video_audio_strip_failed",
  ] as const;

  it("四个新码已登记", () => {
    for (const code of CODES) expect(DIAGNOSTIC_CODES).toContain(code);
  });

  it.each(LOCALES)("%s 下四个码各有互不相同的白话，且不露原码", (locale) => {
    const t = DICTIONARIES[locale];
    const texts = CODES.map((code) => diagnosticCodeText(code, t));
    for (const [index, text] of texts.entries()) {
      expect(text, CODES[index]).not.toBe(t.mediaGenerationFailed);
      expect(text, CODES[index]).not.toContain("_");
    }
    expect(new Set(texts).size).toBe(CODES.length);
  });

  it("带码的失败原因按码翻译：不被「无法连接到生成服务」的旧文本规则抢先", () => {
    const original =
      "[comfy_submission_not_delivered] 无法连接到生成服务（ComfyUI http://gw）：请检查";
    for (const locale of LOCALES) {
      const t = DICTIONARIES[locale];
      const text = diagnosticReasonText(original, t, { locale });
      expect(text).toBe(diagnosticCodeText("comfy_submission_not_delivered", t));
      expect(text).not.toBe(diagnosticCodeText("some_unknown_code", t));
    }
    // 旧数据（没有码）仍走旧规则。
    const legacy = "无法连接到生成服务（ComfyUI http://gw）";
    expect(diagnosticReasonText(legacy, DICTIONARIES.en, { locale: "en" })).toBe(
      DICTIONARIES.en.diagnosticCode_generation_service_unreachable,
    );
  });

  it("未送达说明会自动重试；未确认说明可能重复且建议先核对队列（各语种）", () => {
    expect(diagnosticCodeText("comfy_submission_not_delivered", DICTIONARIES.en)).toMatch(/retry/i);
    expect(diagnosticCodeText("comfy_submission_unconfirmed", DICTIONARIES.en)).toMatch(
      /twice|duplicate/i,
    );
    expect(diagnosticCodeText("comfy_submission_reconciling", DICTIONARIES.en)).toMatch(
      /resubmit|duplicate/i,
    );
  });

  describe("未送达的自动重提白话（D-212）", () => {
    const retrying =
      "[comfy_submission_error] [comfy_submission_not_delivered] The generation service is still unreachable; will retry (1/2)";
    const exhausted =
      "[comfy_submission_error] [comfy_submission_not_delivered] The generation service is still unreachable; will not retry (2/2)";

    it.each([retrying, exhausted])(
      "regression: 展开提交失败保留服务详情，正确显示重试次数（2026-11-28）",
      (reason) => {
        const t = DICTIONARIES.zh;
        expect(diagnosticReasonDetailsText(reason, t)).toBe(
          `${diagnosticReasonText(reason, t)}\n\nThe generation service is still unreachable`,
        );
      },
    );

    it.each(LOCALES)("%s：显示第 N 次自动重提与预占已释放，不露原码与 will retry", (locale) => {
      const t = DICTIONARIES[locale];
      const text = diagnosticReasonText(retrying, t, { locale });
      expect(text).not.toBe(diagnosticCodeText("comfy_submission_not_delivered", t));
      expect(text).toContain("1");
      expect(text).toContain("2");
      expect(text).not.toContain("will retry");
      expect(text).not.toContain("_");
      expect(text).not.toContain("[");
    });

    it.each(LOCALES)("%s：预算用尽给出手动重试指引，且与重试中文案不同", (locale) => {
      const t = DICTIONARIES[locale];
      const text = diagnosticReasonText(exhausted, t, { locale });
      expect(text).not.toBe(diagnosticReasonText(retrying, t, { locale }));
      expect(text).not.toContain("will not retry");
      expect(text).toContain("2");
    });

    it("三语文案分别用各自语言，zh 积分 / ja クレジット（术语表 credits）", () => {
      const en = diagnosticReasonText(retrying, DICTIONARIES.en, { locale: "en" });
      const zh = diagnosticReasonText(retrying, DICTIONARIES.zh, { locale: "zh" });
      const ja = diagnosticReasonText(retrying, DICTIONARIES.ja, { locale: "ja" });
      expect(CJK.test(en)).toBe(false);
      expect(zh).toContain("积分");
      expect(ja).toContain("クレジット");
      expect(en.toLowerCase()).toContain("credits");
    });

    it("没有重试计数的旧原因仍用通用的未送达白话", () => {
      const t = DICTIONARIES.en;
      expect(diagnosticReasonText("[comfy_submission_not_delivered] refused", t)).toBe(
        diagnosticCodeText("comfy_submission_not_delivered", t),
      );
    });
  });
});

describe("产品级诊断码白话（2026-10-12 补全：入队前拒绝、落库完成、技能路由、骨架硬失败）", () => {
  // 本批新登记的码；`chapter_events_required` 之前就有词条，不重复列。
  const NEWLY_REGISTERED = [
    "content_exists",
    "clip_plan_skeleton_required",
    "world_bible_required",
    "story_skeleton_required",
    "adaptation_strategy_required",
    "episode_script_required",
    "shooting_plan_required",
    "episode_assets_required",
    "episode_not_found",
    "project_brief_required",
    "generated_content_missing",
    "invalid_creative_document_task",
    "invalid_input",
    "not_found",
    "skill_route_miss",
    "skill_route_ambiguous",
    "skill_route_skill_unknown",
    "skill_route_skill_disabled",
    "story_source_required",
    "skeleton_stage_dependency_missing",
    "skeleton_source_changed",
    "skeleton_content_changed",
    "skeleton_episode_sources_invalid",
  ] as const;
  // 日文界面文案必含假名；纯汉字只可能是从 zh 抄过来的。
  const KANA = /[぀-ヿ]/;

  it("每个新码都真的登记在册", () => {
    for (const code of NEWLY_REGISTERED) expect(DIAGNOSTIC_CODES).toContain(code);
  });

  it.each(LOCALES)("%s 下每个新码都有白话，且不露原码与下划线", (locale) => {
    const t = DICTIONARIES[locale];
    for (const code of NEWLY_REGISTERED) {
      const text = diagnosticCodeText(code, t);
      expect(text, code).not.toBe(t.mediaGenerationFailed);
      expect(text, code).not.toContain(code);
      expect(text, code).not.toContain("_");
      expect(text.trim(), code).not.toBe("");
    }
  });

  it("三语文案互不相同，且各自用本语言书写", () => {
    for (const code of NEWLY_REGISTERED) {
      const en = diagnosticCodeText(code, DICTIONARIES.en);
      const zh = diagnosticCodeText(code, DICTIONARIES.zh);
      const ja = diagnosticCodeText(code, DICTIONARIES.ja);
      expect(zh, code).not.toBe(en);
      expect(ja, code).not.toBe(en);
      expect(ja, code).not.toBe(zh);
      expect(CJK.test(en), `${code} 的英文文案混入了中日文字符`).toBe(false);
      expect(KANA.test(ja), `${code} 的日文文案没有假名`).toBe(true);
      // 中文文案不搬英文枚举词（设置路径用中文，不写 Skill routing / Settings）。
      expect(/\b(Settings|routing|episode|skeleton|plan)\b/i.test(zh), code).toBe(false);
      expect(HAN_ONLY.test(zh), code).toBe(true);
    }
  });

  it("generated_content_missing 必须说清「什么都没有保存」，不许被读成成功", () => {
    const zh = diagnosticCodeText("generated_content_missing", DICTIONARIES.zh);
    expect(zh).toMatch(/没有|未|什么都没/);
    expect(zh).toMatch(/重试|再生成/);
    expect(zh).not.toMatch(/已完成|已生成|已保存/);
    const en = diagnosticCodeText("generated_content_missing", DICTIONARIES.en);
    expect(en).toMatch(/nothing|not saved/i);
    expect(en).toMatch(/try again|retry/i);
    expect(en).not.toMatch(/completed|saved successfully/i);
    const ja = diagnosticCodeText("generated_content_missing", DICTIONARIES.ja);
    expect(ja).toMatch(/何も保存|保存していません|保存でき/);
    expect(ja).toMatch(/再試行|やり直/);
    expect(ja).not.toMatch(/完了しました|保存しました/);
  });

  it("clip_plan_skeleton_required 按真实判据说故事骨架，码名与白话都不再提世界观", () => {
    for (const locale of LOCALES) {
      const text = diagnosticCodeText("clip_plan_skeleton_required", DICTIONARIES[locale]);
      expect(text, locale).not.toContain("world bible");
      expect(text, locale).not.toContain("世界观");
      // 码名本身也不许出现在白话里（含旧名，它只作别名）。
      expect(text, locale).not.toContain("world_bible_required");
      expect(text, locale).not.toContain("clip_plan_skeleton_required");
    }
    expect(
      diagnosticCodeText("clip_plan_skeleton_required", DICTIONARIES.en).toLowerCase(),
    ).toContain("skeleton");
    expect(diagnosticCodeText("clip_plan_skeleton_required", DICTIONARIES.zh)).toContain(
      "故事骨架",
    );
  });

  it("旧码 world_bible_required 是别名：历史失败行仍出同一句白话，不退化", () => {
    for (const locale of LOCALES) {
      expect(diagnosticCodeText("world_bible_required", DICTIONARIES[locale]), locale).toBe(
        diagnosticCodeText("clip_plan_skeleton_required", DICTIONARIES[locale]),
      );
    }
    // 历史行的真实形态：`[旧码] 中文原文; will not retry (N/M)`。
    const historical = "[world_bible_required] 片段计划需要故事骨架。; will not retry (0/2)";
    for (const locale of LOCALES) {
      expect(diagnosticReasonText(historical, DICTIONARIES[locale], { locale }), locale).toBe(
        diagnosticCodeText("clip_plan_skeleton_required", DICTIONARIES[locale]),
      );
    }
  });

  it("复用既有词条的三个码不复制文案（同一件事只有一处文案）", () => {
    const t = DICTIONARIES.zh;
    expect(diagnosticCodeText("content_exists", t)).toBe(t.contentAlreadyExists);
    expect(diagnosticCodeText("project_brief_required", t)).toBe(t.projectBriefRequired);
    expect(diagnosticCodeText("invalid_input", t)).toBe(t.errInvalidInput);
  });

  it("入队前拒绝的原因原文（真实形态）在三种语言下都出白话", () => {
    // 形态与 `api()` 抛出的一致：`[code] 服务端原文`。
    for (const code of [
      "story_skeleton_required",
      "generated_content_missing",
      "not_found",
    ] as const) {
      for (const locale of LOCALES) {
        const text = diagnosticReasonText(`[${code}] internal detail`, DICTIONARIES[locale], {
          locale,
        });
        expect(text, `${code}/${locale}`).toBe(diagnosticCodeText(code, DICTIONARIES[locale]));
        expect(text, `${code}/${locale}`).not.toBe(DICTIONARIES[locale].mediaGenerationFailed);
      }
    }
  });
});
