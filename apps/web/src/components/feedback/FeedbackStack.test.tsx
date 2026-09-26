/**
 * 反馈条的层级与渲染契约：动作提示不解释动作类型，空栈不渲染，层级只走命名 z 令牌。
 *
 * 为什么混用行为与源码断言：`FeedbackToast` 渲染成静态 HTML 就能断言；「用哪一档层级令牌、不再写数字
 * z-index」是把视觉规范变成回归约束，读源码文本才能守住。
 * fixture：`entry` 的文案是英文占位（组件不查字典，文案由写入方给），`dismissAt: 4000` 表示 4 秒后自动消失。
 * 被扫描文件：`FeedbackStack.tsx`，其文件头登记了注释禁区。
 * 守护的契约：容器 `pointer-events-none` 且定位 `bottom-16 right-4`；层级取 `z-menu`（高于帮助入口、低于
 * `z-modal`）；全文件不得出现数字 z-index；渲染读 `entry.dismissAt` 控制自动消失。
 * 来源：`docs/designs/2026-09-25-视觉规范.md` §4.4（六档 z 令牌）与
 * `docs/designs/2026-08-12-交互反馈与撤销原语.md`。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FeedbackEntry } from "@/lib/feedback/types";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FeedbackStack } from "./FeedbackStack";
import { FeedbackToast } from "./FeedbackToast";

const entry: FeedbackEntry = {
  id: "feedback-1",
  tone: "success",
  message: "Saved",
  count: 2,
  createdAt: 0,
  updatedAt: 0,
  dismissAt: 4000,
  action: { kind: "undo", label: "Undo", onAction: () => undefined },
};

describe("FeedbackStack", () => {
  it("renders a dismissible action toast without interpreting the action kind", () => {
    const html = renderToStaticMarkup(<FeedbackToast entry={entry} onDismiss={() => undefined} />);
    expect(html).toContain("Saved");
    expect(html).toContain("×2");
    expect(html).toContain('data-feedback-action-kind="undo"');
    expect(html).toContain('aria-label="Dismiss"');
  });

  it("does not render an empty stack", () => {
    expect(renderToStaticMarkup(<FeedbackStack />)).toBe("");
  });

  it("keeps feedback above the helper launcher and below modal layers", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./FeedbackStack.tsx", import.meta.url)),
      "utf8",
    );
    expect(source).toContain("pointer-events-none");
    expect(source).toContain("bottom-16 right-4");
    // §4.4：层级用命名的 .z-* 令牌，不写数字 z-index；断言意图不变——高于帮助入口、低于弹窗层，
    // z-menu（50）仍在 z-modal（60）之下。
    expect(source).toContain("z-menu");
    expect(source).not.toMatch(/\bz-\d/);
    expect(source).toContain("entry.dismissAt");
  });
});
