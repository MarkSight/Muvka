/**
 * TaskMetadata 描述列表结构契约（T-E02-F05-013）：`<dd>` 必须与 `<dt>` 同级成对出现，
 * 不能嵌在 `<dt>` 里（HTML 描述列表的内容模型不允许）。用 `renderToStaticMarkup` 解析输出再检查层级。
 *
 * 另含「按登记码渲染」的全量 DOM 证据：把 `DIAGNOSTIC_CODES` 逐个当成失败原因渲染，钉住
 * 「组件用共享映射取白话、摘要是白话、不露原码」这条链路（纯函数层的三语断言在
 * `lib/client/diagnosticCodeText.test.ts`，两边分工不重复）。
 */

import { DIAGNOSTIC_CODES, diagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import { I18nProvider } from "@/lib/i18n/provider";
import { cleanup, fireEvent, render } from "@testing-library/react";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TaskFailureDetails,
  TaskMetadata,
  TaskRemoteRecoverySection,
  failureFirstSentence,
  formatTaskModel,
  taskStepLabel,
} from "./TaskMetadata";

describe("TaskMetadata", () => {
  // 回归：docs/fixlog/2026-10-20-video-approved-keyframe.md。
  it.each([
    [
      "en",
      "The selected model does not support a first-frame image. Switch to an image-to-video model, then generate again.",
    ],
    ["zh", "所选模型不支持首帧图片，请切换到图生视频模型后重新生成。"],
    [
      "ja",
      "選択したモデルは開始フレーム画像に対応していません。画像から動画を生成するモデルに切り替えて、もう一度生成してください。",
    ],
  ] as const)(
    "regression: %s 不支持首帧的摘要和详情提示切换图生模型（2026-10-20）",
    (locale, expected) => {
      window.localStorage.setItem("mal_locale", locale);
      const view = render(
        <I18nProvider>
          <TaskFailureDetails reason="video_first_frame_unsupported" />
        </I18nProvider>,
      );
      try {
        expect(view.container.querySelector("summary")?.textContent).toBe(expected);
        expect(view.container.querySelector("p")?.textContent).toContain(expected);
        expect(view.container.textContent).not.toMatch(
          /approve|批准|承認|video_first_frame_unsupported/i,
        );
      } finally {
        view.unmount();
        window.localStorage.removeItem("mal_locale");
      }
    },
  );

  const html = renderToStaticMarkup(
    <TaskMetadata task={{ createdAt: 1_000, startTime: null, endTime: null }} />,
  );
  const doc = new DOMParser().parseFromString(html, "text/html");

  it("dd 不是 dt 的后代", () => {
    // HTML 解析器会自动把嵌套的 dd 纠正成同级，所以必须检查原始标记而不是解析后的 DOM
    expect(html).not.toMatch(/<dt(?:(?!<\/dt>)[\s\S])*<dd/);
  });

  it("三个字段各有一对同级 dt / dd", () => {
    const dts = doc.querySelectorAll("dt");
    const dds = doc.querySelectorAll("dd");
    expect(dts).toHaveLength(3);
    expect(dds).toHaveLength(3);
    for (const dt of Array.from(dts)) {
      expect(dt.nextElementSibling?.tagName).toBe("DD");
    }
  });
});

describe("failureFirstSentence", () => {
  it("returns the first sentence of the failure reason", () => {
    expect(failureFirstSentence("Provider rejected the request. Retry later. trace=abc")).toBe(
      "Provider rejected the request.",
    );
    expect(failureFirstSentence("模型额度不足。请充值后重试。")).toBe("模型额度不足。");
    expect(failureFirstSentence("first line\nsecond line")).toBe("first line");
  });

  it("does not cut inside dotted tokens and truncates very long single sentences", () => {
    expect(failureFirstSentence("model gpt-4.1 not found")).toBe("model gpt-4.1 not found");
    const long = "x".repeat(400);
    const out = failureFirstSentence(long);
    expect(out.length).toBeLessThanOrEqual(161);
    expect(out.endsWith("…")).toBe(true);
  });

  it("returns an empty string for blank reasons so the caller can use the generic fallback", () => {
    expect(failureFirstSentence("  \n ")).toBe("");
  });
});

describe("TaskFailureDetails", () => {
  it("shows the first sentence in the summary and keeps the full reason in the body", () => {
    const html = renderToStaticMarkup(
      <TaskFailureDetails reason="Provider rejected the request. Retry later." />,
    );
    expect(html).toMatch(/<summary[^>]*>Provider rejected the request\.<\/summary>/);
    expect(html).toContain("Provider rejected the request. Retry later.");
  });

  it("maps a known diagnostic code in the first sentence to plain language", () => {
    const html = renderToStaticMarkup(
      <TaskFailureDetails reason="reference_capacity_insufficient" />,
    );
    const summary = html.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1] ?? "";
    expect(summary).toBe(diagnosticCodeText("reference_capacity_insufficient", DICTIONARIES.en));
    expect(summary).not.toContain("reference_capacity_insufficient");
  });

  it("en 界面里未登记码带中文原文只显示通用文案，原文留在详情", () => {
    const html = renderToStaticMarkup(<TaskFailureDetails reason="[mystery_code] 中文原因" />);
    const summary = html.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1] ?? "";
    expect(summary).toBe(DICTIONARIES.en.mediaGenerationFailed);
    expect(html).toContain("中文原因");
  });

  it("码:chunkId 形式的失败原因在摘要和详情里都显示白话，不露出原码", () => {
    const html = renderToStaticMarkup(
      <TaskFailureDetails reason="asset_extract_unknown_source_chunk:chunk_42" />,
    );
    const expected = diagnosticCodeText("asset_extract_unknown_source_chunk", DICTIONARIES.en);
    expect(expected).not.toBe(DICTIONARIES.en.mediaGenerationFailed);
    expect(html).toContain(expected);
    expect(html).not.toContain("asset_extract_unknown_source_chunk");
    expect(html).not.toContain("chunk_42");
  });

  // 对应 docs/fixlog/2026-10-11-model-input-capacity-guard.md：容量拒绝的白话带窗口与报告输入两个数字，
  // 它们只出现在原因全文里；摘要只看首句会留下 {window}/{input} 占位符。
  it("容量拒绝的摘要与详情都不留未替换的占位符，并保留窗口数字", () => {
    const reason =
      "[deterministic_input_error] The model rejected this request because the 262144-token context " +
      "window cannot hold it: the provider reports at least 196609 input tokens, and the requested " +
      "output budget fills the rest. Reducing the output budget cannot fix this; will not retry (1/3)";
    const html = renderToStaticMarkup(<TaskFailureDetails reason={reason} />);
    const summary = html.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1] ?? "";
    expect(summary).not.toContain("{");
    expect(summary).not.toContain("_");
    expect(html).not.toContain("{window}");
    expect(html).not.toContain("{input}");
    expect(html).toContain("262144");
    expect(html).toContain("196609");
  });

  it("容量不足缺关键帧时摘要与详情显示缺关键帧文案，其余显示超容量文案", () => {
    const missing = renderToStaticMarkup(
      <TaskFailureDetails reason="video_keyframe_approval_required" />,
    );
    const over = renderToStaticMarkup(
      <TaskFailureDetails reason="reference_capacity_insufficient" />,
    );
    const summaryOf = (html: string) => html.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1] ?? "";
    expect(summaryOf(missing)).not.toBe(summaryOf(over));
    expect(summaryOf(missing).toLowerCase()).toContain("keyframe");
    expect(missing).not.toContain("reference_capacity_insufficient");
  });

  it("asset_visual_spec_invalid 带字段路径时显示白话，不露出路径", () => {
    const html = renderToStaticMarkup(
      <TaskFailureDetails reason="asset_visual_spec_invalid:visualSpec.defaultTimeOfDay" />,
    );
    expect(html).toContain(diagnosticCodeText("asset_visual_spec_invalid", DICTIONARIES.en));
    expect(html).not.toContain("defaultTimeOfDay");
    expect(html).not.toContain("asset_visual_spec_invalid");
  });

  it("F-140：真实失败原因 [prompt_dialogue_leak] 摘要是白话，原文不露方括号码", () => {
    const html = renderToStaticMarkup(
      <TaskFailureDetails reason="[prompt_dialogue_leak] 分镜提示词包含对白或字幕正文。; will not retry (0/2); next action: 刷新对象及关联依赖后重试" />,
    );
    const summary = html.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1] ?? "";
    expect(summary).toBe(diagnosticCodeText("prompt_dialogue_leak", DICTIONARIES.en));
    expect(summary).not.toBe(DICTIONARIES.en.mediaGenerationFailed);
    expect(html).not.toContain("prompt_dialogue_leak");
  });

  it("F-140：无码自由文本在摘要里是白话，详情保留原文", () => {
    const html = renderToStaticMarkup(
      <TaskFailureDetails reason="Track has no video prompt — generate the prompt first" />,
    );
    const summary = html.match(/<summary[^>]*>([^<]*)<\/summary>/)?.[1] ?? "";
    expect(summary).not.toBe("");
    expect(summary).not.toContain("—");
    expect(html).toContain("Track has no video prompt");
  });

  it("uses the generic label when the reason is blank", () => {
    const html = renderToStaticMarkup(<TaskFailureDetails reason="   " />);
    expect(html).toMatch(/<summary[^>]*>[^<]+<\/summary>/);
  });
});

/**
 * 全量登记码的 DOM 层证据：把码本身当失败原因渲染一次，断言摘要是白话（不是通用句）、详情等于
 * `diagnosticCodeText` 的取值、整段标记里不出现原码。
 *
 * 输入是合成的「裸码」：真实失败原因还带 `{window}` / `{input}` 这类数字，组件拿全文当 `detail` 替换，
 * 裸码没有数字可替换，所以这里**不断言**占位符已被替换——那条由上面的
 * `deterministic_input_error` 用例覆盖。语言固定 en：三语完整性由 `diagnosticCodeText.test.ts` 覆盖。
 * 用 DOMParser 取解码后的文本，避免 React 把 `'` 转成 `&#x27;` 让字符串比较假红。
 */
describe("TaskFailureDetails 按登记码渲染（全量 DOM 层证据）", () => {
  it.each([...DIAGNOSTIC_CODES])("已登记码 %s 在摘要与详情里都是白话，且不露原码", (code) => {
    const html = renderToStaticMarkup(<TaskFailureDetails reason={code} />);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const summary = doc.querySelector("summary")?.textContent ?? "";
    const body = doc.querySelector("details p")?.textContent ?? "";
    const expected = diagnosticCodeText(code, DICTIONARIES.en);

    // 摘要上限 160 字会加省略号（clampFailureSummary），所以比前缀而不是全等。
    const summaryText = summary.endsWith("…") ? summary.slice(0, -1) : summary;
    expect(expected.startsWith(summaryText)).toBe(true);
    expect(summary).not.toBe(DICTIONARIES.en.mediaGenerationFailed);
    expect(body).toBe(expected);
    expect(html).not.toContain(code);
  });
});

// 回归：docs/fixlog/2026-10-16-漫剧全流程故障修复.md（F11）。
describe("regression: 三语任务失败摘要解释全流程错误并保留自由详情（2026-10-16）", () => {
  it.each(["en", "zh", "ja"] as const)("%s 的嵌套错误保留外层受理结论与取回线索", (locale) => {
    window.localStorage.setItem("mal_locale", locale);
    const detail =
      "[comfy_submission_not_delivered] Cannot connect to generation service; remote job job_42; local result storage/images/one.png";
    const view = render(
      <I18nProvider>
        <TaskFailureDetails reason={`image_result_pending: ${detail}`} />
      </I18nProvider>,
    );
    try {
      const expected = diagnosticCodeText("image_result_pending", DICTIONARIES[locale]);
      expect(view.container.querySelector("summary")?.textContent).toBe(expected);
      const body = view.container.querySelector("p")?.textContent ?? "";
      expect(body.startsWith(expected)).toBe(true);
      expect(body).toContain(detail);
      expect(body).not.toContain("image_result_pending");
    } finally {
      view.unmount();
      window.localStorage.removeItem("mal_locale");
    }
  });

  it.each(["en", "zh", "ja"] as const)(
    "%s 的展开详情保留原任务和文件线索，摘要仍是白话",
    (locale) => {
      window.localStorage.setItem("mal_locale", locale);
      const detail =
        "remoteJobId=job_42; filePath=data://images/result.png; inspect the original task";
      const view = render(
        <I18nProvider>
          <TaskFailureDetails reason={`[image_result_pending] ${detail}`} />
          <TaskFailureDetails reason={`[invalid_output] ${detail}`} />
        </I18nProvider>,
      );
      try {
        for (const [index, code] of ["image_result_pending", "invalid_output"].entries()) {
          const node = view.container.querySelectorAll("details")[index];
          expect(node?.querySelector("summary")?.textContent).toBe(
            diagnosticCodeText(code, DICTIONARIES[locale]),
          );
          expect(node?.querySelector("p")?.textContent).toContain(detail);
          expect(node?.querySelector("p")?.textContent).not.toContain(`[${code}]`);
        }
      } finally {
        view.unmount();
        window.localStorage.removeItem("mal_locale");
      }
    },
  );

  it.each(["en", "zh", "ja"] as const)("%s 的真实组件不暴露机器码摘要", (locale) => {
    window.localStorage.setItem("mal_locale", locale);
    const codes = [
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
    const reasons = [
      ...codes,
      "future_workflow_failure:object_42",
      "Provider stopped. Retry later.",
    ];
    const view = render(
      <I18nProvider>
        {reasons.map((reason) => (
          <TaskFailureDetails key={reason} reason={reason} />
        ))}
      </I18nProvider>,
    );
    try {
      const details = view.container.querySelectorAll("details");
      for (let index = 0; index < codes.length; index++) {
        const code = codes[index] as string;
        const summary = details[index]?.querySelector("summary")?.textContent ?? "";
        const expected = diagnosticCodeText(code, DICTIONARIES[locale]);
        expect(summary, code).toBe(expected);
        expect(summary, code).not.toBe(DICTIONARIES[locale].mediaGenerationFailed);
        expect(summary, code).not.toContain(code);
      }
      expect(details[codes.length]?.querySelector("summary")?.textContent).toBe(
        DICTIONARIES[locale].mediaGenerationFailed,
      );
      expect(details[codes.length]?.querySelector("p")?.textContent).toBe(reasons[codes.length]);
      expect(details[codes.length + 1]?.querySelector("p")?.textContent).toBe(
        "Provider stopped. Retry later.",
      );
    } finally {
      view.unmount();
      window.localStorage.removeItem("mal_locale");
    }
  });
});

describe("taskStepLabel", () => {
  const en = DICTIONARIES.en;
  const zh = DICTIONARIES.zh;

  it("names the concrete step of a creative document task", () => {
    const task = { type: "creative_document_generation", payload: { target: "storyboard_table" } };
    expect(taskStepLabel(zh, task)).toBe("分镜表");
    expect(taskStepLabel(en, task)).toBe("Storyboard table");
  });

  it("returns null for other task types, missing or unknown targets", () => {
    expect(taskStepLabel(en, { type: "creative_document_generation", payload: {} })).toBeNull();
    expect(
      taskStepLabel(en, { type: "chapter_writing", payload: { target: "storyboard_table" } }),
    ).toBeNull();
    expect(
      taskStepLabel(en, { type: "creative_document_generation", payload: { target: "nope" } }),
    ).toBeNull();
  });
});

describe("formatTaskModel", () => {
  it("去掉 openai-compatible 前缀，空值显示破折号", () => {
    expect(formatTaskModel("openai-compatible::gpt-5.5")).toBe("gpt-5.5");
    expect(formatTaskModel(null)).toBe("—");
  });

  it("F-141：ComfyUI 模型引用不显示内部 cwf_ 工作流 id，改显示工作流名", () => {
    for (const model of [
      "comfyui::comfyui-studio-image-ref2:cwf_6c44ccc51663012c",
      "comfyui::comfyui-minimax-h3-studio-t2v:cwf_e50510508dc7e55e",
      "comfyui::comfyui-studio-image-t2i:cwf_f817693253ecf259",
    ]) {
      const text = formatTaskModel(model);
      expect(text, model).not.toContain("cwf_");
      expect(text, model).toContain("studio");
    }
  });

  it("F-141：取不到工作流名时显示三语「ComfyUI 工作流」", () => {
    const en = formatTaskModel("comfyui::cwf_6c44ccc51663012c", DICTIONARIES.en);
    const zh = formatTaskModel("comfyui::cwf_6c44ccc51663012c", DICTIONARIES.zh);
    const ja = formatTaskModel("comfyui::cwf_6c44ccc51663012c", DICTIONARIES.ja);
    for (const text of [en, zh, ja]) expect(text).not.toContain("cwf_");
    expect(new Set([en, zh, ja]).size).toBe(3);
    expect(zh).toContain("ComfyUI");
  });
});

describe("TaskRemoteRecoverySection (D-1116)", () => {
  afterEach(() => {
    cleanup();
  });
  it("renders checking state with running chip", () => {
    const view = render(
      <I18nProvider>
        <TaskRemoteRecoverySection
          projectId="prj_test"
          remoteRecovery={{
            candidateId: "can_1",
            trackId: "trk_1",
            recoveryState: "pending",
            state: "generating",
            errorCode: null,
          }}
        />
      </I18nProvider>,
    );
    expect(view.container.textContent).toContain("Remote result");
    expect(view.container.textContent).toContain("Checking remote result");
    expect(view.container.querySelector(".bg-status-running-soft")).toBeTruthy();
  });

  it("renders recovered state", () => {
    const view = render(
      <I18nProvider>
        <TaskRemoteRecoverySection
          projectId="prj_test"
          remoteRecovery={{
            candidateId: "can_1",
            trackId: "trk_1",
            recoveryState: "recovered",
            state: "succeeded",
            errorCode: null,
          }}
        />
      </I18nProvider>,
    );
    expect(view.container.textContent).toContain("Remote result recovered");
  });

  it("renders interrupted state with neutral chip, recheck button and abandon button", () => {
    const onAction = vi.fn();
    const view = render(
      <I18nProvider>
        <TaskRemoteRecoverySection
          projectId="prj_test"
          remoteRecovery={{
            candidateId: "can_1",
            trackId: "trk_1",
            recoveryState: "interrupted",
            state: "generating",
            errorCode: "remote_recovery_interrupted",
          }}
          onAction={onAction}
        />
      </I18nProvider>,
    );
    expect(view.container.textContent).toContain("Remote check paused");
    expect(view.container.querySelector(".bg-chip")).toBeTruthy();
    const recheckBtn = view.getByRole("button", { name: "Recheck" });
    const abandonBtn = view.getByRole("button", { name: "Give up" });
    expect(recheckBtn).toBeTruthy();
    expect(abandonBtn).toBeTruthy();
    recheckBtn.click();
    expect(onAction).toHaveBeenCalledWith("recheck");
  });

  it("clicking abandon opens confirmation dialog and confirms", () => {
    const onAction = vi.fn();
    const view = render(
      <I18nProvider>
        <TaskRemoteRecoverySection
          projectId="prj_test"
          remoteRecovery={{
            candidateId: "can_1",
            trackId: "trk_1",
            recoveryState: "interrupted",
            state: "generating",
            errorCode: "remote_recovery_interrupted",
          }}
          onAction={onAction}
        />
      </I18nProvider>,
    );
    const abandonBtn = view.getByRole("button", { name: "Give up" });
    fireEvent.click(abandonBtn);
    expect(view.container.textContent).toContain(
      "Give up on this remote result? This action cannot be undone.",
    );
    const confirmButtons = view.getAllByRole("button", { name: "Give up" });
    const modalConfirmBtn = confirmButtons[confirmButtons.length - 1];
    expect(modalConfirmBtn).toBeDefined();
    fireEvent.click(modalConfirmBtn!);
    expect(onAction).toHaveBeenCalledWith("abandon");
  });

  it("renders abandoned or vendor failure with danger text and diagnostic code translation, without recheck button", () => {
    const view = render(
      <I18nProvider>
        <TaskRemoteRecoverySection
          projectId="prj_test"
          remoteRecovery={{
            candidateId: "can_1",
            trackId: "trk_1",
            recoveryState: "abandoned",
            state: "failed",
            errorCode: "remote_recovery_abandoned",
          }}
        />
      </I18nProvider>,
    );
    expect(view.container.querySelector(".text-status-danger-fg")).toBeTruthy();
    expect(view.container.textContent).toContain("You gave up on this result");
    expect(view.queryByRole("button", { name: "Recheck" })).toBeNull();
  });
});
