"use client";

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
import type { RunView } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter, useSearchParams } from "next/navigation";
import { useMemo, useState } from "react";
import { CREATIVE_PLAN_OPERATION_KINDS } from "./ProductionWorkspace";

function unwrap<T>(
  result: { ok: true; value: T } | { ok: false; message?: string; error: string },
): T {
  if (!result.ok) throw new Error(result.message ?? result.error);
  return result.value;
}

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
  const plan = useQuery({
    queryKey: ["creativePlan", props.projectId, props.planId ?? "current"],
    queryFn: async () => unwrap(await fetchPlanSummary(props.projectId, props.planId)),
    enabled: !selectedRunId || !run.data,
    staleTime: 5_000,
  });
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
  const activePlan = planData ?? (runView ? plan.data : null);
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
      const next = new URLSearchParams(searchParams.toString());
      next.set("planId", result.run.planId);
      next.set("runId", result.run.id);
      router.replace(`/p/${props.projectId}/production?${next.toString()}`);
      void queryClient.invalidateQueries({ queryKey: ["productionRuns", props.projectId] });
    },
    onError: (cause: Error) => setError(cause.message),
  });

  const control = useMutation({
    mutationFn: async (action: "pause" | "resume" | "cancel") => {
      // Read latest run data from cache to avoid stale closures over runView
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
    mutationFn: async (input: {
      decisionId: string;
      resolution: "approved" | "revised" | "cancelled";
    }) => {
      if (!selectedRunId) throw new Error("run is not available");
      // Read latest data from cache to avoid stale closures over run.data / me.data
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

  if (runs.isLoading || (selectedRunId && run.isLoading)) {
    return <p className="text-sm text-zinc-400">{t.loading}</p>;
  }
  if (error || run.error || plan.error) {
    return (
      <p className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
        {error ?? (run.error as Error | null)?.message ?? (plan.error as Error | null)?.message}
      </p>
    );
  }
  if (!runView && plan.isLoading) return <p className="text-sm text-zinc-400">{t.loading}</p>;
  if (!runView && !planData)
    return <p className="text-sm text-zinc-400">{t.production_plan_missing}</p>;

  return (
    <div className="space-y-4" data-testid="production-run-workspace">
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

function PlanHeader(props: {
  plan: PlanSummaryData;
  planId: string;
  onStart: () => void;
  startPending: boolean;
  startDisabled: boolean;
}) {
  const { t } = useI18n();
  // Use creative plan title (视听创作方案) for new-style plans; fall back to
  // production_plan_title for backward compatibility with 导演计划.
  const planKind = "kind" in props.plan ? (props.plan as { kind?: string }).kind : undefined;
  const planTitle = planKind === "creative_plan" ? t.creativePlanTitle : t.production_plan_title;
  return (
    <section className="panel space-y-2 p-4" aria-label={planTitle}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-medium text-white">{planTitle}</h2>
          <p className="text-xs text-zinc-500">
            {props.planId} · {t.production_plan_revision} {props.plan.revision}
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
      <p className="text-sm text-zinc-400">
        {t.production_plan_counts}: {props.plan.counts.scenes} / {props.plan.counts.shots} /{" "}
        {props.plan.counts.deliverables}
      </p>
      {props.plan.gaps.length > 0 ? (
        <p className="text-sm text-amber-300">{t.production_plan_gaps}</p>
      ) : null}
      {/* Show operation kind summary for 视听创作方案 */}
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
              <span
                key={opKind}
                className="chip bg-fuchsia-900/50 px-1.5 py-0 text-[10px] text-fuchsia-300"
              >
                {opKind}: {count}
              </span>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
