import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { GhostTextOverlay } from "./GhostTextOverlay";
import { InlineDiffSpan } from "./InlineDiffSpan";
import { RewriteIsolationCard } from "./RewriteIsolationCard";
import {
  REWRITE_CANDIDATE_HISTORY_MAX,
  type RewriteCandidate,
  createRewriteAnchorState,
} from "./rewriteWritebackState";

function candidate(id: string, text = id): RewriteCandidate {
  return { id, text };
}

describe("rewrite writeback state and presentation contracts", () => {
  it("stages a candidate and exposes staged state", () => {
    const controller = createRewriteAnchorState("anchor-1");
    expect(controller.stage(candidate("candidate-1"))).toMatchObject({
      status: "staged",
      currentCandidateId: "candidate-1",
    });
  });

  it("keeps exactly the newest ten candidates in FIFO order", () => {
    const controller = createRewriteAnchorState("anchor-1");
    for (let index = 1; index <= REWRITE_CANDIDATE_HISTORY_MAX + 1; index += 1) {
      controller.stage(candidate(`candidate-${index}`));
    }
    expect(controller.state.candidates).toHaveLength(REWRITE_CANDIDATE_HISTORY_MAX);
    expect(controller.state.candidates[0]?.id).toBe("candidate-2");
    expect(controller.state.candidates.at(-1)?.id).toBe("candidate-11");
  });

  it("accepts the selected candidate and registers one local undo command", () => {
    const register = vi.fn();
    const controller = createRewriteAnchorState("anchor-1", { register });
    controller.stage(candidate("candidate-1", "edited text"));
    expect(controller.accept()).toMatchObject({ status: "accepted", acceptedText: "edited text" });
    expect(register).toHaveBeenCalledTimes(1);
    expect(register.mock.calls[0]?.[0]).toMatchObject({ label: "Accept rewrite" });
  });

  it("accepts edited text instead of the staged candidate text", () => {
    const register = vi.fn();
    const controller = createRewriteAnchorState("anchor-1", { register });
    controller.stage(candidate("candidate-1", "candidate"));
    expect(controller.accept("edited candidate").acceptedText).toBe("edited candidate");
  });

  it("moves a staged candidate to store_only", () => {
    const controller = createRewriteAnchorState("anchor-1");
    controller.stage(candidate("candidate-1", "candidate"));
    expect(controller.storeOnly()).toMatchObject({ status: "store_only", storedText: "candidate" });
  });

  it("moves a staged candidate to discarded without deleting history", () => {
    const controller = createRewriteAnchorState("anchor-1");
    controller.stage(candidate("candidate-1"));
    expect(controller.discard()).toMatchObject({
      status: "discarded",
      discardedCandidateId: "candidate-1",
      candidates: [candidate("candidate-1")],
    });
  });

  it("keeps undo observable while the local registry is a no-op", () => {
    const controller = createRewriteAnchorState("anchor-1");
    controller.stage(candidate("candidate-1"));
    controller.accept();
    expect(controller.undo().status).toBe("accepted");
  });

  it("renders a gray ghost suggestion with its accessible label", () => {
    const html = renderToStaticMarkup(
      React.createElement(GhostTextOverlay, {
        anchorRect: { top: 10, left: 20, height: 16 },
        suggestionText: " suggestion",
        onAccept: vi.fn(),
        onReject: vi.fn(),
        ariaLabel: "Inline rewrite suggestion",
      }),
    );
    expect(html).toContain("Inline rewrite suggestion");
    expect(html).toContain("text-fg-subtle");
    expect(html).toContain("suggestion");
  });

  it("renders inline before/after diff actions", () => {
    const html = renderToStaticMarkup(
      React.createElement(InlineDiffSpan, {
        before: "before",
        after: "after",
        onAccept: vi.fn(),
        onReject: vi.fn(),
        labels: { accept: "Use", reject: "Keep" },
      }),
    );
    expect(html).toContain("<del");
    expect(html).toContain("<mark");
    expect(html).toContain("Use");
    expect(html).toContain("Keep");
  });

  it("renders changed paragraph tokens, actions, edit, and history affordances", () => {
    const html = renderToStaticMarkup(
      React.createElement(RewriteIsolationCard, {
        sourceText: "old paragraph",
        candidate: candidate("candidate-1", "new paragraph"),
        candidates: [
          candidate("candidate-1", "new paragraph"),
          candidate("candidate-2", "another"),
        ],
        onAccept: vi.fn(),
        onStoreOnly: vi.fn(),
        onDiscard: vi.fn(),
      }),
    );
    // §2.4 登记语义色：改写差异高亮从裸 amber 迁到 warning 语义 token
    // （原断言 bg-amber-300/25）。行为断言（Accept/Store only/Discard/Edit/History）不变。
    expect(html).toContain("bg-status-warning-soft");
    expect(html).toContain("text-status-warning-fg");
    expect(html).toContain("Accept");
    expect(html).toContain("Store only");
    expect(html).toContain("Discard");
    expect(html).toContain("Edit");
    expect(html).toContain("History");
  });
});
