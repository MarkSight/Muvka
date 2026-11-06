"use client";

/**
 * 单次参考片拉片报告页面（D-807）：
 * 展示单次拉片的节奏、镜头分析表格与状态，支持继续、停止、重试台词与删除。
 *
 * 数据通道：`useQuery` + `getBreakdown` → `/api/projects/[projectId]/breakdowns/[breakdownId]`。
 * 轮询策略：在 state 为 queued / running 或 dialogue.state 为 pending 时每 2000 ms 轮询；
 * 终态停止轮询。
 */

import { BreakdownReport } from "@/components/breakdown/BreakdownReport";
import { api } from "@/lib/api";
import {
  breakdownPollingInterval,
  breakdownQueryKey,
  breakdownsQueryKey,
  deleteBreakdown,
  getBreakdown,
  resumeBreakdown,
  retryBreakdownDialogue,
} from "@/lib/client/referenceBreakdowns";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";

export default function BreakdownDetailPage() {
  const params = useParams<{ projectId: string; breakdownId: string }>();
  const { projectId, breakdownId } = params;
  const { t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();

  const queryKey = breakdownQueryKey(projectId, breakdownId);

  const breakdownQ = useQuery({
    queryKey,
    queryFn: () => getBreakdown(projectId, breakdownId),
    refetchInterval: (query) => {
      const data = query.state.data;
      return breakdownPollingInterval(data?.breakdown);
    },
  });

  const resumeMutation = useMutation({
    mutationFn: () => resumeBreakdown(projectId, breakdownId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });

  const stopMutation = useMutation({
    mutationFn: async () => {
      const taskId = breakdownQ.data?.breakdown?.taskId;
      if (!taskId) return;
      return api(`/api/projects/${projectId}/tasks/${taskId}/cancel`, {
        method: "POST",
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });

  const dialogueMutation = useMutation({
    mutationFn: () => retryBreakdownDialogue(projectId, breakdownId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteBreakdown(projectId, breakdownId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: breakdownsQueryKey(projectId) });
      router.push(`/p/${projectId}/breakdowns`);
    },
  });

  if (breakdownQ.isLoading) {
    return (
      <div className="flex h-full items-center justify-center text-13 text-fg-subtle">
        {t.loading}
      </div>
    );
  }

  if (breakdownQ.isError || !breakdownQ.data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6">
        <p className="text-14 text-fg-muted">
          {(breakdownQ.error as Error)?.message ?? t.operationFailed}
        </p>
        <Link
          href={`/p/${projectId}/breakdowns`}
          className="button-secondary flex items-center gap-1.5 px-3 py-1.5 text-12"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{t.breakdown_pageTitle}</span>
        </Link>
      </div>
    );
  }

  const { breakdown, shots } = breakdownQ.data;

  return (
    <div className="flex h-full flex-col gap-4 p-6">
      {/* 顶部返回面包屑 */}
      <div className="flex items-center gap-2">
        <Link
          href={`/p/${projectId}/breakdowns`}
          className="flex items-center gap-1.5 text-12 font-medium text-fg-muted hover:text-fg"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{t.breakdown_pageTitle}</span>
        </Link>
      </div>

      {/* 报告主体 */}
      <div className="min-h-0 flex-1">
        <BreakdownReport
          breakdown={breakdown}
          shots={shots}
          projectId={projectId}
          onDelete={() => deleteMutation.mutate()}
          onResume={() => resumeMutation.mutate()}
          onStop={() => stopMutation.mutate()}
          onRetryDialogue={() => dialogueMutation.mutate()}
        />
      </div>
    </div>
  );
}
