/**
 * 反馈与撤销的组合契约：撤销由消费方的 action 回调决定怎么执行，未挂载 Provider 时的错误码保持稳定。
 *
 * 为什么混用行为与源码断言：撤销的执行次数与状态流是行为，直接构造 store 与撤销注册表断言；「没挂 Provider
 * 时报哪个错误码」是跨文件错误契约，读源码文本即可，起运行时用例还得先把 Provider 摘掉。
 * fixture：`beforeEach` 重置反馈 store 与撤销注册表，用例之间不残留；文案是英文占位，由写入方提供。
 * 被扫描文件：`lib/feedback/useFeedback.ts`、`lib/feedback/useStatusAnnouncer.ts` 与
 * `FeedbackProvider.tsx`，它们的文件头各自登记了注释禁区。
 * 守护的契约：动作回调在用户点击前不执行；重复执行同一撤销动作只有第一次生效，之后返回 `not_found`；未挂载
 * 时分别抛 `feedback:not_mounted` / `announcer:not_mounted`；Provider 挂载时把两个 mounted 标记都置真。
 * 来源：`docs/designs/2026-08-12-交互反馈与撤销原语.md`。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { useFeedbackStore } from "@/lib/feedback/feedbackStore";
import { registerUndoAction, resetUndoRegistry, runUndoAction } from "@/lib/feedback/undoRegistry";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackToast } from "./FeedbackToast";

describe("feedback and undo composition", () => {
  beforeEach(() => {
    useFeedbackStore.getState().reset();
    resetUndoRegistry();
  });

  it("leaves undo execution to the consumer action callback", async () => {
    const execute = vi.fn(async () => ({ ok: true as const }));
    registerUndoAction({ id: "composition", scope: "test", label: "Undo", execute });
    const action = async () => {
      const result = await runUndoAction("composition");
      useFeedbackStore.getState().notify({
        tone: result.ok ? "success" : "error",
        message: result.ok ? "Undone" : result.reason,
      });
    };
    useFeedbackStore.getState().notify({
      tone: "info",
      message: "Saved",
      action: { kind: "undo", label: "Undo", onAction: action },
    });
    const entry = useFeedbackStore.getState().visible[0];
    if (!entry) throw new Error("feedback entry was not created");
    renderToStaticMarkup(<FeedbackToast entry={entry} onDismiss={() => undefined} />);
    expect(execute).not.toHaveBeenCalled();
    await action();
    await action();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(useFeedbackStore.getState().visible.map((item) => item.message)).toEqual([
      "Saved",
      "Undone",
      "not_found",
    ]);
  });

  it("keeps provider mounting errors explicit and stable", () => {
    const hookSource = readFileSync(
      fileURLToPath(new URL("../../lib/feedback/useFeedback.ts", import.meta.url)),
      "utf8",
    );
    const announcerSource = readFileSync(
      fileURLToPath(new URL("../../lib/feedback/useStatusAnnouncer.ts", import.meta.url)),
      "utf8",
    );
    const providerSource = readFileSync(
      fileURLToPath(new URL("./FeedbackProvider.tsx", import.meta.url)),
      "utf8",
    );
    expect(hookSource).toContain('Error("feedback:not_mounted")');
    expect(announcerSource).toContain('Error("announcer:not_mounted")');
    expect(providerSource).toContain("setFeedbackMounted(true)");
    expect(providerSource).toContain("setAnnouncerMounted(true)");
  });
});
