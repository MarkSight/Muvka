"use client";

import { CreativeDocumentGenerateButton } from "@/components/CreativeDocumentGenerateButton";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import {
  type ClipPlanAssetOption,
  type ClipPlanOption,
  ClipPlanTable,
} from "@/components/promo/ClipPlanTable";
import { api } from "@/lib/api";
import type { Dict } from "@/lib/i18n/dictionaries";
import { useI18n } from "@/lib/i18n/provider";
import { type ClipBrief, ClipBriefSchema } from "@markartland/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

type PlanningKind = "skeleton" | "strategy" | "clip_plan";
type PlanningState = "loading" | "empty" | "ready" | "error";

export function planningState(input: {
  isLoading: boolean;
  isError: boolean;
  content: string;
}): PlanningState {
  if (input.isLoading) return "loading";
  if (input.isError) return "error";
  return input.content.trim() ? "ready" : "empty";
}

interface WorkspaceResponse {
  workspace: {
    content: string;
    structured: Record<string, unknown>;
    version: number;
  } | null;
}

const kinds: Array<{
  kind: PlanningKind;
  titleKey: keyof Dict;
  nextKey: keyof Dict;
}> = [
  {
    kind: "skeleton",
    titleKey: "docGamePromoWorldBible",
    nextKey: "promoPlanningSkeletonNext",
  },
  {
    kind: "strategy",
    titleKey: "docGamePromoNarrativeStrategy",
    nextKey: "promoPlanningStrategyNext",
  },
  {
    kind: "clip_plan",
    titleKey: "docGamePromoClipPlan",
    nextKey: "promoPlanningClipPlanNext",
  },
];

function optionList(values: string[]): ClipPlanOption[] {
  return values.map((id) => ({ id, label: id }));
}

export function PromoPlanningFlow({
  projectId,
  clipPlanOnly = false,
}: {
  projectId: string;
  clipPlanOnly?: boolean;
}) {
  const visibleKinds = clipPlanOnly ? kinds.filter((spec) => spec.kind === "clip_plan") : kinds;
  return (
    <div className="space-y-4" data-testid="promo-planning-flow">
      {visibleKinds.map((spec) => (
        <PromoPlanningCard key={spec.kind} projectId={projectId} spec={spec} />
      ))}
    </div>
  );
}

function PromoPlanningCard({
  projectId,
  spec,
}: {
  projectId: string;
  spec: (typeof kinds)[number];
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const workspace = useQuery({
    queryKey: ["workspace", projectId, spec.kind],
    queryFn: () => api<WorkspaceResponse>(`/api/projects/${projectId}/workspaces/${spec.kind}`),
  });
  const current = workspace.data?.workspace;
  const content = current?.content ?? "";
  const state = planningState({
    isLoading: workspace.isLoading,
    isError: workspace.isError,
    content,
  });
  const save = useMutation({
    mutationFn: (input: { content: string; structured?: Record<string, unknown> }) =>
      api(`/api/projects/${projectId}/workspaces/${spec.kind}`, {
        method: "PUT",
        json: {
          content: input.content,
          ...(input.structured ? { structured: input.structured } : {}),
          expectedVersion: current?.version ?? 0,
        },
      }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["workspace", projectId, spec.kind] }),
  });

  const structured = current?.structured ?? {};
  const rows = useMemo(() => {
    const rawRows = Array.isArray(structured.rows) ? structured.rows : [];
    return rawRows.flatMap((row) => {
      const parsed = ClipBriefSchema.safeParse(row);
      return parsed.success ? [parsed.data] : [];
    });
  }, [structured.rows]);
  const assets = useQuery({
    queryKey: ["assets", projectId, "promo-plan"],
    queryFn: () =>
      api<{
        assets: Array<{
          id: string;
          name: string;
          type: string;
          referenceImagePath?: string | null;
        }>;
      }>(`/api/projects/${projectId}/assets?view=summary`),
    enabled: spec.kind === "clip_plan",
  });
  const assetOptions: ClipPlanAssetOption[] = (assets.data?.assets ?? []).map((asset) => ({
    id: asset.id,
    name: asset.name,
    type: asset.type,
    thumbnailUrl: asset.referenceImagePath,
  }));
  const narrativeStyles = optionList(rows.map((row) => row.narrativeStyleId));
  const sceneStyles = optionList(rows.map((row) => row.sceneStyleId));
  const hookTypes = optionList(rows.map((row) => row.hookType));

  return (
    <section className="panel result-surface space-y-3 p-4" data-state={state}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-accent-fg">{spec.kind}</p>
          <h2 className="text-base font-medium text-fg-heading">{t[spec.titleKey]}</h2>
          {state === "empty" && <p className="mt-1 text-xs text-fg-subtle">{t[spec.nextKey]}</p>}
        </div>
        {state === "empty" && spec.kind !== "clip_plan" && (
          <CreativeDocumentGenerateButton
            projectId={projectId}
            target={spec.kind}
            label={t.generateCurrentContent}
          />
        )}
      </div>
      {state === "loading" && <p className="text-sm text-fg-subtle">{t.loading}</p>}
      {state === "error" && (
        <p className="text-sm text-status-danger-fg">{t.promoPlanningLoadError}</p>
      )}
      {state === "empty" && spec.kind === "clip_plan" && <ClipPlanEmpty projectId={projectId} />}
      {state === "ready" && spec.kind !== "clip_plan" && (
        <MarkdownEditor
          content={content}
          heading={t[spec.titleKey]}
          saving={save.isPending}
          onSave={({ content: nextContent }) => save.mutateAsync({ content: nextContent })}
          heightClass="min-h-40"
        />
      )}
      {spec.kind === "clip_plan" && state !== "loading" && state !== "error" && (
        <ClipPlanTable
          rows={rows}
          assets={assetOptions}
          narrativeStyles={narrativeStyles}
          sceneStyles={sceneStyles}
          hookTypes={hookTypes}
          onChange={(nextRows) =>
            save.mutate({ content, structured: { ...structured, rows: nextRows } })
          }
        />
      )}
    </section>
  );
}

function ClipPlanEmpty({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const generate = useMutation({
    mutationFn: () =>
      api(`/api/projects/${projectId}/clip-plan/rows/generate`, {
        method: "POST",
        json: { count: 1 },
      }),
  });
  return (
    <button
      type="button"
      className="btn"
      disabled={generate.isPending}
      onClick={() => generate.mutate()}
    >
      {generate.isPending ? t.generating : t.promoPlanningGenerateFirst}
    </button>
  );
}
