/**
 * TaskMetadata 描述列表结构契约（T-E02-F05-013）：`<dd>` 必须与 `<dt>` 同级成对出现，
 * 不能嵌在 `<dt>` 里（HTML 描述列表的内容模型不允许）。用 `renderToStaticMarkup` 解析输出再检查层级。
 */

import { diagnosticCodeText } from "@/lib/client/diagnosticCodeText";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  TaskFailureDetails,
  TaskMetadata,
  failureFirstSentence,
  formatTaskModel,
  taskStepLabel,
} from "./TaskMetadata";

describe("TaskMetadata", () => {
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
      <TaskFailureDetails reason="reference_capacity_insufficient:the required reference closure cannot be carried by this profile and no qualified keyframe carrier exists" />,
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

  it("falls back to the generic label only when the reason is blank", () => {
    const html = renderToStaticMarkup(<TaskFailureDetails reason="   " />);
    expect(html).toMatch(/<summary[^>]*>[^<]+<\/summary>/);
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
