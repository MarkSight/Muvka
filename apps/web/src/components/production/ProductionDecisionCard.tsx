"use client";

/**
 * 制作首页的决策卡：普通用户唯一会被提问的地方，只渲染一条待决决策的真实问题。
 *
 * 数据通道：`ProductionRunWorkspace` 把 `fetchRunWithDecisions` 的 `decisions` 中命中
 * `view.pendingDecisions` 的那条传进来，回答经 `onResolve` 回到 run 命令；本组件不发请求。
 * 边界：回答只走 run 命令的 `approved` / `revised` / `cancelled` 三种取值；不审批工具、不审批预算，
 * 那是另一套词汇（contracts.md 的 RUN）。
 * 状态：只处理「有待决项」这一种；没有待决项时由 `ProductionWorkspace` 决定不渲染本卡。
 * 布局：单列、无断点分叉。
 * 决策是服务端事件日志上的只追加投影（见
 * `apps/web/src/app/api/projects/[projectId]/production-runs/[runId]/decisions/route.ts`），已回答过的
 * 决策不会因重复请求被改写。
 * @see docs/backlogs/2026-09-06-unified-creation/contracts.md
 */

import { useI18n } from "@/lib/i18n/provider";
import type { RunView } from "@markartland/shared";

/** 一条待决决策的展示字段；`kind` 由服务端给，界面只透传。 */
export interface ProductionDecision {
  /** 决策 id；回答时原样带回。 */
  decisionId: string;
  /** 服务端给出的问题原文；界面不改写、不翻译。 */
  question: string;
  /** 决策分类；由服务端给出，界面只透传不判断。 */
  kind: string;
}

/**
 * 渲染一条待决决策：标题、问题原文和「批准 / 修改 / 取消」三个回答。
 *
 * 回答原样交给 `onResolve`，本组件不跟踪提交状态、不等待结果；重复点击由服务端的「已回答不再改写」
 * 兜住。
 */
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

/**
 * 由 `RunView` 推出用户可见的阶段，不编造进度百分比。
 *
 * 判定顺序就是优先级：被阻断 > 有待决问题（等用户）> 已取消（历史无法核实）> 已完成（按缺失交付物与
 * 完成数区分 complete / partial）> 其余非终态（planning / running / paused）都归 queued。暂停提示由
 * `ProductionWorkspace` 按 `view.status` 单独渲染，这里不再造一个阶段值。
 *
 * 返回值里的 `empty` 不由本函数产出，是给 `ProductionWorkspace` 的空视图复用同一取值域。
 */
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
