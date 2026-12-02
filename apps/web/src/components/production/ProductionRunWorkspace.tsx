"use client";

/**
 * 制作运行工作台：读计划摘要与运行视图、发起运行、暂停/继续/取消、回答决策。
 *
 * 数据通道：全部经 `@/lib/client/productionRuns` 的 helper 打
 * `/api/projects/:projectId/production-runs` 与 `/api/projects/:projectId/plans`；没有 SSE，运行视图靠
 * 5 秒轮询加 mutation 后的 query key 失效刷新。
 * query key：`["productionRuns", projectId]`、`["productionRun", projectId, selectedRunId]`、
 * `["creativePlan", projectId, planId ?? "current"]`、`["authMe"]`（回答决策要当前用户 id）。
 * 状态：runs/run 加载中 → 一行 loading；任一查询出错或 mutation 失败 → 一行错误；既没有 run 也没有
 * plan → `production_plan_missing`。发起运行的前置条件：计划有必交付项，且 `gaps` 为空。
 * 边界：运行状态、决策结果、修订号都由服务端定；这里只发命令并把 URL 参数换成新的 runId。
 */

import { ProductionWorkspace } from "@/components/production/ProductionWorkspace";
import {
  type PlanData,
  type PlanSummaryData,
  createRun,
  fetchPlanSummary,
  fetchRunWithDecisions,
  fetchRuns,
  resolveDecision,
  submitAction,
} from "@/lib/client/productionRuns";
import { useI18n } from "@/lib/i18n/provider";
import type { RunView } from "@muvka/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import { CREATIVE_PLAN_OPERATION_KINDS, CREATIVE_PLAN_STAGES } from "./ProductionWorkspace";

/** 把 client helper 的 `ClientResponse` 拆成值或抛错；错误消息优先取 `message`，退回稳定 `error` code。 */
function unwrap<T>(
  result: { ok: true; value: T } | { ok: false; message?: string; error: string },
): T {
  if (!result.ok) throw new Error(result.message ?? result.error);
  return result.value;
}

/**
 * 渲染运行工作台：计划头 + 运行视图（`ProductionWorkspace`）。
 *
 * 当前运行按 `runId` 参数选，没有参数时取该计划下第一条运行；`planId` 只在没有选中运行时作为参数传给
 * 计划接口。控制与决策的 pending 状态只用来禁用按钮，不阻塞其他区块。
 */
export function ProductionRunWorkspace(props: {
  projectId: string;
  planId?: string;
  runId?: string;
}) {
  const { t } = useI18n();
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [startRequestId] = useState(() => `start-run-${crypto.randomUUID()}`);

  // 运行列表：短 staleTime，选中运行后由下面的 run 查询承担 5 秒轮询
  const runs = useQuery({
    queryKey: ["productionRuns", props.projectId],
    queryFn: async () => unwrap(await fetchRuns(props.projectId)),
    staleTime: 2_000,
  });
  const selectedRunId =
    props.runId ?? runs.data?.runs.find((run) => !props.planId || run.planId === props.planId)?.id;
  const run = useQuery({
    queryKey: ["productionRun", props.projectId, selectedRunId],
    queryFn: async () => unwrap(await fetchRunWithDecisions(props.projectId, selectedRunId ?? "")),
    enabled: Boolean(selectedRunId),
    refetchInterval: selectedRunId ? 5_000 : false,
  });
  // 计划摘要：没有选中运行、或运行数据还没到时启用（那两种情况下运行视图给不出计划头）
  const plan = useQuery({
    queryKey: ["creativePlan", props.projectId, props.planId ?? "current"],
    queryFn: async () => unwrap(await fetchPlanSummary(props.projectId, props.planId)),
    enabled: !selectedRunId || !run.data,
    staleTime: 5_000,
  });
  // 回答决策要 `answeredBy`，取当前登录用户；me 接口没有项目隔离，所以 key 里不带 projectId
  const me = useQuery({
    queryKey: ["authMe"],
    queryFn: () =>
      fetch("/api/auth/me").then(
        (response) => response.json() as Promise<{ user: { id: string } | null }>,
      ),
    staleTime: 60_000,
  });

  const planData: PlanData | null = plan.data ?? null;
  const runView: RunView | null = run.data?.view ?? null;
  // planData 为 null 时右侧也取不到值：activePlan 与 planData 等价，没有可渲染的计划头
  const activePlan = planData ?? (runView ? plan.data : null);
  // 决策卡只需要这三个字段；快照哈希等留在原始数据里，回答时再从缓存取
  const decisions = useMemo(
    () =>
      (run.data?.decisions ?? []).map((decision) => ({
        decisionId: decision.decisionId,
        question: decision.question,
        kind: decision.kind,
      })),
    [run.data?.decisions],
  );

  const start = useMutation({
    /**
     * 发起一次运行。`startRequestId` 在挂载时生成一次，同一实例重复提交共用它——服务端按
     * `requestId` + 正文哈希去重，命中时返回既有运行并标 `reused`。`expectedRevision` 是计划的 CAS 值。
     * 本地先挡两种计划：没有必交付项、有未解决的 `gaps`（服务端还会再校验一次）。
     */
    mutationFn: async () => {
      if (!planData) throw new Error("creative plan is not available");
      const required = planData.summary.deliverables
        .filter((deliverable) => deliverable.required)
        .map((deliverable) => deliverable.id);
      if (required.length === 0) throw new Error("creative plan has no required deliverable");
      if (planData.summary.gaps.length > 0)
        throw new Error("creative plan has unresolved references");
      return unwrap(
        await createRun(props.projectId, {
          planId: planData.planId,
          requestId: startRequestId,
          expectedRevision: planData.revision,
          deliverableIds: required,
          executionMode: "auto",
        }),
      );
    },
    onSuccess: (result) => {
      // 把新 runId 写进 URL 并用 replace（不新增历史条目），随后失效运行列表
      const next = new URLSearchParams(searchParams.toString());
      next.set("planId", result.run.planId);
      next.set("runId", result.run.id);
      router.replace(`/p/${props.projectId}/production?${next.toString()}`);
      void queryClient.invalidateQueries({ queryKey: ["productionRuns", props.projectId] });
    },
    onError: (cause: Error) => setError(cause.message),
  });

  const control = useMutation({
    /** 暂停/继续/取消：带当前 revision 做 CAS，成功后只失效这一条运行的查询。 */
    mutationFn: async (action: "pause" | "resume" | "cancel") => {
      // 从缓存读最新的 run 数据，避免闭包拿到上一次渲染的 runView 与 revision
      const latestRun = queryClient.getQueryData<{ view: RunView }>([
        "productionRun",
        props.projectId,
        selectedRunId,
      ]);
      const latestView = latestRun?.view ?? runView;
      if (!latestView) throw new Error("run is not available");
      return unwrap(
        await submitAction(
          props.projectId,
          latestView.runId,
          action,
          undefined,
          latestView.revision,
        ),
      );
    },
    onSuccess: () =>
      void queryClient.invalidateQueries({
        queryKey: ["productionRun", props.projectId, selectedRunId],
      }),
    onError: (cause: Error) => setError(cause.message),
  });

  const decision = useMutation({
    /**
     * 回答一条待决决策。
     *
     * `answeredBy` 取当前登录用户 id；`displayedSnapshotHash` 取缓存里那条决策的快照哈希——它代表用户
     * 看到的那一版数据，与服务端提问时不一致会被拒（409），避免拿过期上下文拍板。两者缺一即报错。
     */
    mutationFn: async (input: {
      decisionId: string;
      resolution: "approved" | "revised" | "cancelled";
    }) => {
      if (!selectedRunId) throw new Error("run is not available");
      // 同样从缓存取最新数据，避免闭包里的 run.data / me.data 过期
      const latestRunData = queryClient.getQueryData<{
        decisions: {
          decisionId: string;
          snapshotHash: string;
        }[];
      }>(["productionRun", props.projectId, selectedRunId]);
      const latestMe = queryClient.getQueryData<{ user: { id: string } | null }>(["authMe"]);
      const decisions = latestRunData?.decisions ?? run.data?.decisions ?? [];
      const source = decisions.find((item) => item.decisionId === input.decisionId);
      const actorId = latestMe?.user?.id ?? me.data?.user?.id;
      if (!source || !actorId)
        throw new Error("authenticated user is required to resolve a decision");
      return unwrap(
        await resolveDecision(props.projectId, selectedRunId, {
          decisionId: input.decisionId,
          resolution: input.resolution,
          answeredBy: actorId,
          displayedSnapshotHash: source.snapshotHash,
        }),
      );
    },
    onSuccess: () =>
      void queryClient.invalidateQueries({
        queryKey: ["productionRun", props.projectId, selectedRunId],
      }),
    onError: (cause: Error) => setError(cause.message),
  });

  // 顺序要紧：先等加载，再报错，最后才判「没有计划」——plan 仍在加载时不能先闪缺失提示
  if (runs.isLoading || (selectedRunId && run.isLoading)) {
    return <p className="text-14 text-fg-muted">{t.loading}</p>;
  }
  if (error || run.error || plan.error) {
    return (
      <p className="rounded-lg border border-status-danger-border bg-status-danger-soft p-3 text-13 text-status-danger-fg">
        {error ?? (run.error as Error | null)?.message ?? (plan.error as Error | null)?.message}
      </p>
    );
  }
  if (!runView && plan.isLoading) return <p className="text-14 text-fg-muted">{t.loading}</p>;
  if (!runView && !planData)
    return <p className="text-14 text-fg-muted">{t.production_plan_missing}</p>;

  return (
    <div className="production-run-desk" data-testid="production-run-workspace">
      {activePlan ? (
        <PlanHeader
          plan={activePlan.summary}
          planId={planData?.planId ?? runView?.planRef.planId ?? ""}
          onStart={() => start.mutate()}
          startPending={start.isPending}
          startDisabled={Boolean(!planData || activePlan.summary.gaps.length > 0)}
        />
      ) : null}
      {runView ? (
        <ProductionWorkspace
          view={runView}
          artifact={null}
          decisions={decisions}
          controlPending={control.isPending}
          onResolveDecision={(decisionId, resolution) =>
            decision.mutate({ decisionId, resolution })
          }
          onControl={(action) => control.mutate(action)}
        />
      ) : null}
    </div>
  );
}

/**
 * 计划摘要头：标题、planId + 修订号、场景/分镜/交付物计数、缺口提示与「开始」按钮；视听创作方案还会
 * 按操作类别列出条数（为 0 的类别不显示）。
 *
 * 标题按 `kind` 选：`creative_plan` 用视听创作方案文案，其余（旧「导演计划」数据）回退到
 * `production_plan_title`，属于遗留兼容读取（D-028）。
 * `startDisabled` 由调用方给出（没有计划数据或有缺口时置真）。
 */
function PlanHeader(props: {
  plan: PlanSummaryData;
  planId: string;
  onStart: () => void;
  startPending: boolean;
  startDisabled: boolean;
}) {
  const { t } = useI18n();
  // 新式方案（creative_plan）用视听创作方案的标题；旧数据没有这个 kind，回退到「导演计划」文案
  const planKind = "kind" in props.plan ? (props.plan as { kind?: string }).kind : undefined;
  const planTitle = planKind === "creative_plan" ? t.creativePlanTitle : t.production_plan_title;
  return (
    <section className="production-plan-overview stage-card" aria-label={planTitle}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-18 font-medium text-fg-heading">{planTitle}</h2>
          <p className="text-12 text-fg-muted">
            {t.production_plan_revision} {props.plan.revision}
          </p>
        </div>
        <button
          type="button"
          className="btn"
          disabled={props.startDisabled || props.startPending}
          onClick={props.onStart}
        >
          {props.startPending ? t.production_start_pending : t.production_start}
        </button>
      </div>
      <dl className="production-plan-counts" aria-label={t.production_plan_counts}>
        {[
          [t.scenes, props.plan.counts.scenes],
          [t.breakdown_shotCount, props.plan.counts.shots],
          [t.production_progress_deliverables, props.plan.counts.deliverables],
        ].map(([label, count]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{count}</dd>
          </div>
        ))}
      </dl>
      <details className="production-plan-id">
        <summary>{t.uiTechnicalDetails}</summary>
        <code>{props.planId}</code>
      </details>
      {props.plan.gaps.length > 0 ? (
        <p className="text-14 text-status-warning-fg">{t.production_plan_gaps}</p>
      ) : null}
      {/* 视听创作方案按操作类别给条数；为 0 的类别不占位置 */}
      {planKind === "creative_plan" &&
      "operationKinds" in props.plan &&
      (props.plan as { operationKinds?: Record<string, number> }).operationKinds ? (
        <div className="mt-2 flex flex-wrap gap-1">
          {CREATIVE_PLAN_OPERATION_KINDS.map((opKind) => {
            const operationKinds =
              (props.plan as { operationKinds?: Record<string, number> }).operationKinds ?? {};
            const count = operationKinds[opKind] ?? 0;
            if (count === 0) return null;
            return (
              <span key={opKind} className="chip bg-chip px-1.5 py-0 text-10 text-fg-muted">
                {t[CREATIVE_PLAN_STAGES[opKind] as keyof typeof t]} · {count}
              </span>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
