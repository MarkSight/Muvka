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
    // §4.4: layers use the named .z-* ladder, not a raw numeric z-index. The
    // assertion's intent (above the helper launcher, below modal layers) is
    // unchanged — z-menu (50) still sits under z-modal (60).
    expect(source).toContain("z-menu");
    expect(source).not.toMatch(/\bz-\d/);
    expect(source).toContain("entry.dismissAt");
  });
});
