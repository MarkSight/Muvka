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
