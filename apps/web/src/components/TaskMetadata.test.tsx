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
