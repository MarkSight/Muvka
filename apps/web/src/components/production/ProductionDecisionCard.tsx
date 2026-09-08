"use client";

import type { RunView } from "@markartland/shared";
import { useI18n } from "@/lib/i18n/provider";

/**
 * I-01 — the aggregated decision card. The single place a normal user is
 * asked something: it renders ONLY a pending decision's real question and
 * answers through run commands. Nothing here approves tools or budgets —
 * those are separate vocabularies (contracts.md RUN).
 */

export interface ProductionDecision {
  decisionId: string;
  question: string;
  kind: string;
}

export function ProductionDecisionCard(props: {
  decision: ProductionDecision;
  onResolve: (decisionId: string, resolution: "approved" | "revised" | "cancelled") => void;
}) {
  const { t } = useI18n();
  const { decision, onResolve } = props;
  return (
    <section
      className="production-decision-card"
      data-decision-id={decision.decisionId}
      aria-label={t.production_decision_card}
    >
      <h3>{t.production_decision_title}</h3>
      <p className="production-decision-question">{decision.question}</p>
      <div className="production-decision-actions">
        <button
          type="button"
          className="production-primary-action"
          onClick={() => onResolve(decision.decisionId, "approved")}
        >
          {t.production_decision_approve}
        </button>
        <button type="button" onClick={() => onResolve(decision.decisionId, "revised")}>
          {t.production_decision_revise}
        </button>
        <button type="button" onClick={() => onResolve(decision.decisionId, "cancelled")}>
          {t.production_decision_cancel}
        </button>
      </div>
    </section>
  );
}

/** Derive the user-facing phase from a RunView without inventing progress. */
export function runPhase(
  view: RunView,
): "empty" | "queued" | "waiting_user" | "error" | "partial" | "complete" | "history_unverified" {
  if (view.status === "blocked") return "error";
  if (view.pendingDecisions.length > 0) return "waiting_user";
  if (view.status === "cancelled") return "history_unverified";
  if (view.status === "completed") {
    return view.missingDeliverables.length === 0 &&
      view.completedDeliverables.length >= view.expectedDeliverables.length
      ? "complete"
      : "partial";
  }
  return "queued";
}
