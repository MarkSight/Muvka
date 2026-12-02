"use client";

/**
 * 制作首页的主体：四个常驻区块——当前作品、决策、系统进度、修订/交付控制。
 *
 * 数据通道：进度只来自传入的 `RunView`（计划 + 作品 + 事件），不读聊天文本、不编造百分比；本组件不发
 * 请求，决策与控制都通过回调交给 owner。
 * 状态（`data-phase`）：empty（`view` 为 null，不是 `runPhase` 的取值）；其余 queued、waiting_user、
 * error、partial、complete、history_unverified 都出自 `runPhase`。没有任何事需要用户处理时不出现主操作
 * 按钮，已有专家视图仍可达。
 * 兼容：`workflowStages` 不在共享的 `RunView` schema 里（视听创作方案后加的字段），旧 view 没这个字段
 * 就整块不渲染；阶段名经 `CREATIVE_PLAN_STAGES` 映射到字典 key，缺 key 时回退显示 kind 原文。
 * 布局：单列，断点行为全在 CSS 类里，组件不做档位分叉。
 */

import { useI18n } from "@/lib/i18n/provider";
import type { RunView } from "@muvka/shared";
import {
  type ProductionDecision,
  ProductionDecisionCard,
  runPhase,
} from "./ProductionDecisionCard";
import { type ProductionArtifact, ProductionResult } from "./ProductionResult";

/** 视听创作方案的六个操作类别，顺序即流程顺序，与 plan 投影里 `operationKinds` 的取值域一致。 */
export const CREATIVE_PLAN_OPERATION_KINDS = [
  "prepare",
  "generate",
  "assess",
  "repair",
  "compose",
  "deliver",
] as const;
/** 视听创作方案的操作类别取值；是 `CREATIVE_PLAN_OPERATION_KINDS` 的元素类型。 */
export type CreativePlanOperationKind = (typeof CREATIVE_PLAN_OPERATION_KINDS)[number];

/** 操作类别 → 字典 key；值是 key 不是文案，界面用 `t[...]` 取本地化阶段名。 */
export const CREATIVE_PLAN_STAGES: Record<CreativePlanOperationKind, string> = {
  prepare: "creativePlanStagePrepare",
  generate: "creativePlanStageGenerate",
  assess: "creativePlanStageAssess",
  repair: "creativePlanStageRepair",
  compose: "creativePlanStageCompose",
  deliver: "creativePlanStageDeliver",
};

/**
 * 渲染制作首页主体。
 *
 * `view` 为 null 时只给空态与提示（`data-phase="empty"`）；有 view 时按 `runPhase` 定阶段，一次只渲染
 * 一条待决决策（`decisions` 里第一个命中 `pendingDecisions` 的），并把控制按钮按当前 status 收窄。
 */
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

      {pendingDecision && (
        <div className="production-decisions">
          <ProductionDecisionCard decision={pendingDecision} onResolve={onResolveDecision} />
        </div>
      )}

      {/* 视听创作方案的工作流阶段（T-E06-F01-037）；用 in 判断后再断言读取，旧 view 没有该字段 */}
      {"workflowStages" in view &&
      Array.isArray(view.workflowStages) &&
      view.workflowStages.length > 0 ? (
        <section className="production-stages" aria-label={t.creativePlanStagesTitle}>
          <h2>{t.creativePlanStagesTitle}</h2>
          <div className="production-stages-grid">
            {/* 阶段颜色按状态取 status token：completed→success、running→running、failed→danger，其余中性 */}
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

      {(view.status === "running" || view.status === "paused") && (
        <section className="production-controls" aria-label={t.production_controls_title}>
          <h2>{t.production_controls_title}</h2>
          {/* 按 status 收窄按钮：running 给暂停+取消，paused 给继续+取消，终态不给；提交中全部禁用 */}
          <div className="production-controls-actions">
            {view.status === "running" ? (
              <button
                type="button"
                className="btn btn-outline"
                disabled={controlPending}
                onClick={() => onControl("pause")}
              >
                {t.production_control_pause}
              </button>
            ) : null}
            {view.status === "paused" ? (
              <button
                type="button"
                className="btn production-primary-action"
                disabled={controlPending}
                onClick={() => onControl("resume")}
              >
                {t.production_control_resume}
              </button>
            ) : null}
            {view.status === "running" || view.status === "paused" ? (
              <button
                type="button"
                className="btn-ghost"
                disabled={controlPending}
                onClick={() => onControl("cancel")}
              >
                {t.production_control_cancel}
              </button>
            ) : null}
          </div>
        </section>
      )}
    </div>
  );
}
