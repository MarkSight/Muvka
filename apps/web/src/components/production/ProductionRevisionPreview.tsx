"use client";

import type { PlanPatch } from "@markartland/shared";

/**
 * I-05 — preview a plan patch before applying.
 *
 * Shows what changed (patch ops summary) and affected items.
 */

export interface ProductionRevisionPreviewProps {
  patch: PlanPatch;
  currentPlan: { id?: string; revision?: number };
  onApply: () => void;
  onCancel: () => void;
  budgetView?: { available: number | null; reserved: number; estimatedCost?: number } | null;
}

export function describeOp(op: PlanPatch["ops"][number]): string {
  switch (op.op) {
    case "set_brief":
      return "更新项目简介";
    case "set_story":
      return "更新故事结构";
    case "upsert_facts":
      return `更新 ${op.facts.length} 项事实`;
    case "remove_facts":
      return `移除 ${op.ids.length} 项事实`;
    case "upsert_anchors":
      return `更新 ${op.anchors.length} 个锚点`;
    case "remove_anchors":
      return `移除 ${op.ids.length} 个锚点`;
    case "upsert_shots":
      return `更新 ${op.shots.length} 个镜头`;
    case "remove_shots":
      return `移除 ${op.ids.length} 个镜头`;
    case "upsert_groups":
      return `更新 ${op.groups.length} 个生成组`;
    case "remove_groups":
      return `移除 ${op.ids.length} 个生成组`;
    case "upsert_deliverables":
      return `更新 ${op.deliverables.length} 个交付物`;
    case "remove_deliverables":
      return `移除 ${op.ids.length} 个交付物`;
    default:
      return "未知操作";
  }
}

export function ProductionRevisionPreview({
  patch,
  currentPlan,
  onApply,
  onCancel,
  budgetView,
}: ProductionRevisionPreviewProps) {
  const descriptions = patch.ops.map((op) => describeOp(op));

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
      <h3 className="mb-2 text-lg font-semibold text-gray-900">变更预览</h3>

      {patch.summary && <p className="mb-3 text-sm text-gray-600">{patch.summary}</p>}

      <p className="mb-3 text-sm text-gray-500">
        计划 <strong>{currentPlan.id ?? patch.planId}</strong> (修订版{" "}
        {currentPlan.revision ?? patch.baseRevision}) — {descriptions.length} 项操作
      </p>

      <ul className="mb-4 space-y-1">
        {descriptions.map((desc, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: ops have no unique id and this snapshot list never reorders.
          <li key={i} className="flex items-start gap-2 text-sm text-gray-700">
            <span className="mt-0.5 h-1.5 w-1.5 shrink-0 rounded-full bg-blue-500" />
            {desc}
          </li>
        ))}
      </ul>

      {budgetView && (
        <div className="mb-4 rounded bg-gray-50 p-3 text-sm">
          <span className="font-medium text-gray-700">预算：</span>
          {budgetView.available !== null ? (
            <span className="text-gray-600">
              可用 {budgetView.available} / 已预留 {budgetView.reserved}
            </span>
          ) : (
            <span className="text-amber-600">未知（无法精确估算）</span>
          )}
          {budgetView.estimatedCost !== undefined && (
            <span className="ml-2 text-gray-500">· 预估 {budgetView.estimatedCost}</span>
          )}
        </div>
      )}

      <div className="flex gap-3">
        <button
          type="button"
          onClick={onApply}
          className="rounded bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700"
        >
          应用变更
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
        >
          取消
        </button>
      </div>
    </div>
  );
}
