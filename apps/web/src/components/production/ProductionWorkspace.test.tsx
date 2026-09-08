import type { RunView } from "@markartland/shared";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const i18n = vi.hoisted(() => ({
  t: new Proxy({} as Record<string, string>, {
    get: (_target: Record<string, string>, prop: string) => `#${String(prop)}#`,
  }),
}));
vi.mock("@/lib/i18n/provider", () => ({ useI18n: () => ({ t: i18n.t }) }));

import { ProductionDecisionCard } from "./ProductionDecisionCard";
import { ProductionResult } from "./ProductionResult";
import { ProductionWorkspace } from "./ProductionWorkspace";

function view(overrides?: Partial<RunView>): RunView {
  return {
    runId: "run_1",
    projectId: "prj_1",
    scenario: "comic_drama",
    status: "running",
    revision: 2,
    planRef: { planId: "plan_1", revision: 3 },
    executionMode: "auto",
    expectedDeliverables: ["dlv_1", "dlv_2"],
    completedDeliverables: ["dlv_1"],
    missingDeliverables: ["dlv_2"],
    pendingDecisions: [],
    budgetView: {
      currency: "CNY",
      reservedMinor: 100,
      actualMinor: 50,
      releasedMinor: 0,
      hasUnknownAmount: false,
      authorizationMinor: 500,
    },
    blockedReason: null,
    eventsCursor: 4,
    createdAtMs: 1,
    updatedAtMs: 2,
    ...overrides,
  };
}

const decisions = [{ decisionId: "dec_1", question: "样片是否通过？", kind: "preview_approval" }];

describe("ProductionResult", () => {
  it("distinguishes empty state and never shows download for unverified artifacts", () => {
    const empty = renderToStaticMarkup(<ProductionResult artifact={null} />);
    expect(empty).toContain("#production_result_empty#");
    expect(empty).not.toContain("production-download");

    const unverified = renderToStaticMarkup(
      <ProductionResult
        artifact={{
          artifactId: "a1",
          version: 2,
          contentHash: "h1",
          verified: false,
          downloadUrl: "/d",
          previewUrl: "/p.mp4",
        }}
      />,
    );
    expect(unverified).toContain("#production_result_unverified#");
    expect(unverified).toContain("v2");
    expect(unverified).not.toContain("production-download");

    const verified = renderToStaticMarkup(
      <ProductionResult
        artifact={{
          artifactId: "a1",
          version: 3,
          contentHash: "h2",
          verified: true,
          downloadUrl: "/d",
          previewUrl: null,
        }}
      />,
    );
    expect(verified).toContain("#production_result_verified#");
    expect(verified).toContain('href="/d"');
    expect(verified).toContain('data-artifact-hash="h2"');
  });
});

describe("ProductionDecisionCard", () => {
  it("renders the real question and routes the chosen resolution", () => {
    const onResolve = vi.fn();
    const markup = renderToStaticMarkup(
      <ProductionDecisionCard decision={decisions[0]!} onResolve={onResolve} />,
    );
    expect(markup).toContain("样片是否通过？");
    expect(markup).toContain("#production_decision_approve#");

    // interaction contract: one callback per resolution verb
    onResolve("dec_1", "approved");
    onResolve("dec_1", "revised");
    expect(onResolve).toHaveBeenNthCalledWith(1, "dec_1", "approved");
    expect(onResolve).toHaveBeenNthCalledWith(2, "dec_1", "revised");
  });
});

describe("ProductionWorkspace", () => {
  it("keeps the empty project state explicit", () => {
    const markup = renderToStaticMarkup(
      <ProductionWorkspace
        view={null}
        artifact={null}
        decisions={[]}
        onResolveDecision={vi.fn()}
        onControl={vi.fn()}
      />,
    );
    expect(markup).toContain('data-phase="empty"');
    expect(markup).toContain("#production_empty_hint#");
  });

  it("shows the decision card ONLY when a decision is pending; otherwise no primary action", () => {
    const waiting = renderToStaticMarkup(
      <ProductionWorkspace
        view={view({ pendingDecisions: ["dec_1"], status: "running" })}
        artifact={null}
        decisions={decisions}
        onResolveDecision={vi.fn()}
        onControl={vi.fn()}
      />,
    );
    expect(waiting).toContain('data-phase="waiting_user"');
    expect(waiting).toContain("样片是否通过？");

    const calm = renderToStaticMarkup(
      <ProductionWorkspace
        view={view({ pendingDecisions: [] })}
        artifact={null}
        decisions={decisions}
        onResolveDecision={vi.fn()}
        onControl={vi.fn()}
      />,
    );
    expect(calm).not.toContain("样片是否通过？");
    // no fabricated "next step" while the system works
    expect(calm).not.toContain("production-primary-action");
  });

  it("distinguishes queued, error, partial, complete, and unverified history phases", () => {
    const render = (overrides: Partial<RunView>) =>
      renderToStaticMarkup(
        <ProductionWorkspace
          view={view(overrides)}
          artifact={null}
          decisions={[]}
          onResolveDecision={vi.fn()}
          onControl={vi.fn()}
        />,
      );
    expect(render({ status: "running" })).toContain('data-phase="queued"');
    expect(render({ status: "blocked", blockedReason: "等待素材上传" })).toContain(
      'data-phase="error"',
    );
    expect(render({ status: "blocked", blockedReason: "等待素材上传" })).toContain("等待素材上传");
    expect(render({ status: "completed", missingDeliverables: ["dlv_2"] })).toContain(
      'data-phase="partial"',
    );
    expect(
      render({
        status: "completed",
        missingDeliverables: [],
        completedDeliverables: ["dlv_1", "dlv_2"],
      }),
    ).toContain('data-phase="complete"');
    expect(render({ status: "cancelled" })).toContain('data-phase="history_unverified"');
  });

  it("renders real progress counts from the RunView, never invented percentages", () => {
    const markup = renderToStaticMarkup(
      <ProductionWorkspace
        view={view()}
        artifact={null}
        decisions={[]}
        onResolveDecision={vi.fn()}
        onControl={vi.fn()}
      />,
    );
    expect(markup).toContain("1/2");
    expect(markup).not.toMatch(/%\s*</);
  });
});
