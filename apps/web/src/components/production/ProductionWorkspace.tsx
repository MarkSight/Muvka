"use client";

import { useI18n } from "@/lib/i18n/provider";
import type { RunView } from "@markartland/shared";
import {
  type ProductionDecision,
  ProductionDecisionCard,
  runPhase,
} from "./ProductionDecisionCard";
import { type ProductionArtifact, ProductionResult } from "./ProductionResult";

/**
 * I-01 — the single production home page body. Four persistent blocks:
 * current work, decisions, system progress, and revision/delivery controls.
 * Progress comes from the RunView only (plan + artifacts + events) — never
 * from chat text, never a fabricated percentage. When nothing needs the user
 * there is NO primary action button; existing expert views stay reachable.
 */

export function ProductionWorkspace(props: {
  view: RunView | null;
  artifact: ProductionArtifact | null;
  decisions: ProductionDecision[];
  onResolveDecision: (decisionId: string, resolution: "approved" | "revised" | "cancelled") => void;
  onControl: (action: "pause" | "resume" | "cancel") => void;
}) {
  const { t } = useI18n();
  const { view, artifact, decisions, onResolveDecision, onControl } = props;

  if (!view) {
    return (
      <div className="production-workspace production-workspace-empty" data-phase="empty">
        <ProductionResult artifact={null} />
        <p>{t.production_empty_hint}</p>
      </div>
    );
  }

  const phase = runPhase(view);
  const pendingDecision = decisions.find((decision) =>
    view.pendingDecisions.includes(decision.decisionId),
  );
  const completed = view.completedDeliverables.length;
  const expected = view.expectedDeliverables.length;

  return (
    <div className="production-workspace" data-phase={phase}>
      <ProductionResult artifact={artifact} />

      <div className="production-decisions">
        {pendingDecision ? (
          <ProductionDecisionCard decision={pendingDecision} onResolve={onResolveDecision} />
        ) : null}
      </div>

      <section className="production-progress" aria-label={t.production_progress_title}>
        <h2>{t.production_progress_title}</h2>
        <p className="production-progress-counts">
          {t.production_progress_deliverables}: {completed}/{expected}
        </p>
        {view.blockedReason ? (
          <p className="production-progress-blocked" data-testid="production-blocked-reason">
            {view.blockedReason}
          </p>
        ) : null}
        {view.status === "paused" ? <p>{t.production_status_paused}</p> : null}
      </section>

      <section className="production-controls" aria-label={t.production_controls_title}>
        <h2>{t.production_controls_title}</h2>
        <div className="production-controls-actions">
          {view.status === "running" ? (
            <button type="button" onClick={() => onControl("pause")}>
              {t.production_control_pause}
            </button>
          ) : null}
          {view.status === "paused" ? (
            <button
              type="button"
              className="production-primary-action"
              onClick={() => onControl("resume")}
            >
              {t.production_control_resume}
            </button>
          ) : null}
          {view.status === "running" || view.status === "paused" ? (
            <button type="button" onClick={() => onControl("cancel")}>
              {t.production_control_cancel}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
