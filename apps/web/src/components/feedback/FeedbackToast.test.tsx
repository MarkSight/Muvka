/**
 * FeedbackToast 的消息映射契约：已登记诊断码显示白话，普通文本原样。
 *
 * fixture：`entry.message` 分别取已登记码 `chapter_events_required`、含码的句子与普通用户文本；
 * 渲染在默认（英文）I18n 上下文里，白话取自字典 `diagnosticCode_chapter_events_required`。
 * 守护的契约：不吞用户内容（未命中码时不改写、不套通用失败文案）。
 * 来源：第 4 轮回归 G-1-5（全局 mutation 错误直接露出机器码）。
 */
import type { FeedbackEntry } from "@/lib/feedback/types";
import { DICTIONARIES } from "@/lib/i18n/dictionaries";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FeedbackToast } from "./FeedbackToast";

function render(message: string): string {
  const entry: FeedbackEntry = {
    id: "f1",
    tone: "error",
    message,
    count: 1,
    createdAt: 0,
    updatedAt: 0,
    dismissAt: null,
  } as FeedbackEntry;
  return renderToStaticMarkup(<FeedbackToast entry={entry} onDismiss={() => undefined} />);
}

describe("FeedbackToast message mapping", () => {
  const plain = DICTIONARIES.en.diagnosticCode_chapter_events_required;

  it("shows plain language for a registered diagnostic code", () => {
    const html = render("chapter_events_required");
    expect(plain).toBeTruthy();
    expect(html).toContain(plain.replace(/'/g, "&#x27;"));
    expect(html).not.toContain("chapter_events_required");
  });

  it("maps a code embedded in a sentence", () => {
    const html = render("Request failed: chapter_events_required.");
    expect(html).not.toContain("chapter_events_required");
  });

  it("leaves ordinary text untouched", () => {
    expect(render("Saved your notes")).toContain("Saved your notes");
    expect(render("unknown_code_xyz")).toContain("unknown_code_xyz");
  });
});
