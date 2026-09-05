"use client";

import { EpisodeScriptsPanel } from "@/components/EpisodeScriptsPanel";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { CampaignConceptBoard } from "@/components/ad/CampaignConceptBoard";
import { ProductBriefPanel } from "@/components/ad/ProductBriefPanel";
import { SellingPointsPanel } from "@/components/ad/SellingPointsPanel";
import { BranchGraphEditor } from "@/components/branch/BranchGraphEditor";
import { PromoPlanningFlow } from "@/components/promo/PromoPlanningFlow";
import { useWorkflowAnchor } from "@/components/workflow/useWorkflowAnchor";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { scenarioDocumentLabel } from "@/lib/scenarios/documentLabels";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";

/**
 * The script area: project-level planning workspaces and durable multi-episode
 * scripts share one peer tab set. The three documents are the same rows in
 * every scenario; only their names are scenario-specific (a course outline is
 * not a story skeleton).
 *
 * For ad_series, additional tabs expose the product brief, selling points and
 * campaign concept panels that drive the advertising pipeline.
 */
export default function ScriptPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  const { setAnchor } = useWorkflowAnchor(projectId);
  // Same query key the project layout already populates, so this is a cache
  // read in practice rather than a second request.
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  const scenarioId = project.data?.project.projectType ?? null;
  const isAdSeries = scenarioId === "ad_series";
  const isGameVideo = scenarioId === "game_video";
  const isGamePromo = scenarioId === "game_promo";

  if (isGamePromo) {
    return (
      <div className="space-y-6">
        <h1 className="text-lg font-semibold text-white">{t.script}</h1>
        <PromoPlanningFlow projectId={projectId} />
      </div>
    );
  }

  const baseTabs = [
    { kind: "skeleton", label: scenarioDocumentLabel(t, scenarioId, "skeleton") },
    // Branch structure tab — only for game_video scenario
    ...(isGameVideo
      ? [
          {
            kind: "branch-graph",
            label: scenarioDocumentLabel(t, scenarioId, "branchGraph"),
            children: <BranchGraphEditor projectId={projectId} />,
          },
        ]
      : []),
    { kind: "strategy", label: scenarioDocumentLabel(t, scenarioId, "strategy") },
    {
      kind: "episode-scripts",
      label: scenarioDocumentLabel(t, scenarioId, "episodeScripts"),
      children: (
        <EpisodeScriptsPanel
          projectId={projectId}
          onFocusEpisode={(episodeId) =>
            setAnchor({ stageId: "script", objectKind: "script_episode", objectId: episodeId })
          }
        />
      ),
    },
  ];

  const adTabs = isAdSeries
    ? [
        {
          kind: "ad-product",
          label: t.adProductBrief,
          children: <ProductBriefPanel projectId={projectId} />,
        },
        {
          kind: "ad-selling-points",
          label: t.adSellingPoints,
          children: <SellingPointsPanel projectId={projectId} />,
        },
        {
          kind: "ad-concept",
          label: t.adCampaignConcept,
          children: <CampaignConceptBoard projectId={projectId} />,
        },
      ]
    : [];

  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold text-white">{t.script}</h1>
      <WorkspaceTabs projectId={projectId} tabs={[...adTabs, ...baseTabs]} />
      <PromoPlanningFlow projectId={projectId} clipPlanOnly />
    </div>
  );
}
