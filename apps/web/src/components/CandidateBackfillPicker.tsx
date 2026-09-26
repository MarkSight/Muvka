"use client";

/**
 * 回填选择器：从别的轨道已成功的候选里挑一个挂到当前轨，不重新计算、不调用 provider。
 *
 * 数据通道：候选列表由父级查询后经 props 传入，本组件不发请求；点选后把候选 id 交给 `onPick`，
 * 实际回填请求由父级的 mutation 发起。
 * 边界与提交语义：点选即提交，没有二次确认、没有取消入口，也不管理焦点（不使用对话框）——需要确认
 * 或撤销的场景由调用方负责。不负责候选的加载、排序与配额。
 * 状态集合：没有可用候选时显示空态文案；没有 loading / error 分支（查询态归父级）。
 * 响应式：按钮整行铺满，窄屏可点区域不变。动画：无。
 */

import { useI18n } from "@/lib/i18n/provider";
import React from "react";

/** 候选的最小字段集；`filePath` 为空表示还没产出可用的成品。 */
export interface BackfillCandidate {
  id: string;
  /** 所属轨道；与当前轨道相同的不参与回填。 */
  trackId: string;
  /** 任务状态枚举，只有 `succeeded` 可回填。 */
  state: string;
  /** `null` 表示没有产出文件（生成中或失败），不可回填。 */
  filePath: string | null;
  /** 该候选派生自哪个候选的谱系记录（见 generations/derive）；等于自身 id 属自引用，排除。 */
  sourceCandidateId?: string | null;
}
/**
 * 可选候选列表：只列「别的轨道 + 已成功 + 有文件 + 来源不是自身的」候选。
 *
 * 四条过滤都为了防止回填出一个不可用或自引用的结果；被过滤掉的候选不解释原因，也不占位。
 */
export function CandidateBackfillPicker({
  candidates,
  currentTrackId,
  onPick,
}: {
  candidates: BackfillCandidate[];
  currentTrackId: string;
  onPick: (candidateId: string) => void;
}) {
  const { t } = useI18n();
  const available = candidates.filter(
    (candidate) =>
      candidate.trackId !== currentTrackId &&
      candidate.state === "succeeded" &&
      !!candidate.filePath &&
      candidate.sourceCandidateId !== candidate.id,
  );
  return (
    <section className="space-y-2" data-testid="candidate-backfill-picker">
      <h3 className="text-xs font-medium text-fg-muted">{t.backfillCandidate}</h3>
      <p className="text-xs text-fg-subtle">{t.backfillNoCompute}</p>
      {available.length === 0 ? (
        <p className="text-xs text-fg-subtle">{t.empty}</p>
      ) : (
        available.map((candidate) => (
          <button
            type="button"
            key={candidate.id}
            className="btn-ghost btn-xs block w-full text-left"
            onClick={() => onPick(candidate.id)}
          >
            {candidate.id}
          </button>
        ))
      )}
    </section>
  );
}
