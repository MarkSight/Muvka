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
 *
 * Updated for 视听创作方案 (Audio-Visual Creative Plan) — the new plan type
 * replaces "导演计划" (shooting plan) terminology. Backward-compatible with
 * existing shooting_plan kind data.
 */

/** Operation kinds used in the 视听创作方案 workflow. */
export const CREATIVE_PLAN_OPERATION_KINDS = [
  "prepare",
  "generate",
  "assess",
  "repair",
  "compose",
  "deliver",
] as const;
export type CreativePlanOperationKind = (typeof CREATIVE_PLAN_OPERATION_KINDS)[number];

/** Stage labels mapped from operation kind to a human-readable workflow stage. */
export const CREATIVE_PLAN_STAGES: Record<CreativePlanOperationKind, string> = {
  prepare: "creativePlanStagePrepare",
  generate: "creativePlanStageGenerate",
  assess: "creativePlanStageAssess",
  repair: "creativePlanStageRepair",
  compose: "creativePlanStageCompose",
  deliver: "creativePlanStageDeliver",
};

export function ProductionWorkspace(props: {
  view: RunView | null;
  artifact: ProductionArtifact | null;
  decisions: ProductionDecision[];
  controlPending?: boolean;
  onResolveDecision: (decisionId: string, resolution: "approved" | "revised" | "cancelled") => void;
  onControl: (action: "pause" | "resume" | "cancel") => void;
}) {
  const { t } = useI18n();
  const { view, artifact, decisions, controlPending = false, onResolveDecision, onControl } = props;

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

      {/* 视听创作方案 workflow stages (T-E06-F01-037) */}
      {"workflowStages" in view &&
      Array.isArray(view.workflowStages) &&
      view.workflowStages.length > 0 ? (
        <section className="production-stages" aria-label={t.creativePlanStagesTitle}>
          <h2>{t.creativePlanStagesTitle}</h2>
          <div className="production-stages-grid">
            {(
              view as RunView & {
                workflowStages: { kind: string; status: string; progress?: string }[];
              }
            ).workflowStages.map((stage) => (
              <div
                key={stage.kind}
                className={`production-stage-chip ${
                  stage.status === "completed"
                    ? "text-status-success-fg"
                    : stage.status === "running"
                      ? "text-status-running-fg"
                      : stage.status === "failed"
                        ? "text-status-danger-fg"
                        : "text-fg-subtle"
                }`}
                data-stage-kind={stage.kind}
                data-stage-status={stage.status}
              >
                <span className="production-stage-label">
                  {t[
                    CREATIVE_PLAN_STAGES[stage.kind as CreativePlanOperationKind] as keyof typeof t
                  ] ?? stage.kind}
                </span>
                {stage.status === "running" ? (
                  <span className="production-stage-progress">{stage.progress ?? ""}</span>
                ) : null}
              </div>
            ))}
          </div>
        </section>
      ) : null}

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
            <button type="button" disabled={controlPending} onClick={() => onControl("pause")}>
              {t.production_control_pause}
            </button>
          ) : null}
          {view.status === "paused" ? (
            <button
              type="button"
              className="production-primary-action"
              disabled={controlPending}
              onClick={() => onControl("resume")}
            >
              {t.production_control_resume}
            </button>
          ) : null}
          {view.status === "running" || view.status === "paused" ? (
            <button type="button" disabled={controlPending} onClick={() => onControl("cancel")}>
              {t.production_control_cancel}
            </button>
          ) : null}
        </div>
      </section>
    </div>
  );
}
