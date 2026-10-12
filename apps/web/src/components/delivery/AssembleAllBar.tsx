"use client";

/**
 * 交付页顶部条（D-513）：草稿装配开关与说明、「全部装配」。
 *
 * 数据通道：`POST delivery/assemble-all`（每个画幅各一次，服务端逐集独立预检）→ 汇总 `submitted / blocked / upToDate` 的集数；
 * 成功后失效全部预检与任务查询，各格自行刷新。草稿开关是页面级状态（`draft` 由页面持有），影响所有格子的预检与装配请求。
 * 规则（U-2）：草稿装配允许放宽「仅草稿条件」的轨，成片标草稿，永不进合集与导出——说明文字常驻，不藏在提示里。
 * 失败：以白话展示；两个画幅里任一次失败都视为整次失败，不显示部分汇总。
 */
import { ASSEMBLY_ASPECTS } from "@/lib/client/deliveryAssembly";
import { invalidateTasksQuery } from "@/lib/client/queryInvalidation";
import { actionFailureText, submitAction, useServerAction } from "@/lib/client/serverActions";
import { interpolateMessage } from "@/lib/i18n/interpolate";
import { useI18n } from "@/lib/i18n/provider";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useState } from "react";

interface AssembleAllResponse {
  submitted: unknown[];
  blocked: unknown[];
  upToDate: unknown[];
}

export function AssembleAllBar({
  projectId,
  locale,
  draft,
  onDraftChange,
}: {
  projectId: string;
  locale: string;
  draft: boolean;
  onDraftChange: (draft: boolean) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const action = useServerAction();
  const [summary, setSummary] = useState<{
    submitted: number;
    blocked: number;
    upToDate: number;
  } | null>(null);

  async function assembleAll() {
    setSummary(null);
    const done = await action.run(async () => {
      const total = { submitted: 0, blocked: 0, upToDate: 0 };
      for (const aspect of ASSEMBLY_ASPECTS) {
        const result = await submitAction<AssembleAllResponse>(
          `/api/projects/${projectId}/delivery/assemble-all`,
          { method: "POST", json: { aspect, locale, draft } },
        );
        if (!result.ok) return result;
        total.submitted += result.data.submitted.length;
        total.blocked += result.data.blocked.length;
        total.upToDate += result.data.upToDate.length;
      }
      return { ok: true as const, data: total };
    });
    queryClient.invalidateQueries({ queryKey: ["delivery-readiness", projectId] });
    if (done) {
      invalidateTasksQuery(queryClient, projectId);
      setSummary(done.data);
    }
  }

  return (
    <section className="panel space-y-2 p-4" aria-label={t.assemblyAllAction}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-13 text-fg">
          <input
            type="checkbox"
            checked={draft}
            onChange={(event) => onDraftChange(event.target.checked)}
          />
          {t.assemblyDraftToggle}
        </label>
        <button type="button" className="btn" disabled={action.busy} onClick={assembleAll}>
          {action.busy && <Loader2 size={12} className="animate-spin" />}
          {t.assemblyAllAction}
        </button>
      </div>
      <p className="text-12 text-fg-subtle">{t.assemblyDraftNote}</p>
      {summary && (
        <p className="text-13 text-fg-muted">{interpolateMessage(t.assemblyAllSummary, summary)}</p>
      )}
      {action.failure && (
        <p
          role="alert"
          className="rounded-lg border border-status-danger-border bg-status-danger-soft p-2 text-12 text-status-danger-fg"
        >
          {actionFailureText(action.failure, t)}
        </p>
      )}
    </section>
  );
}
