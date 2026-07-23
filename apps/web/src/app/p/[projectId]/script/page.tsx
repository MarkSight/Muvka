"use client";

import { EpisodeScriptsPanel } from "@/components/EpisodeScriptsPanel";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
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
 */
export default function ScriptPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  // Same query key the project layout already populates, so this is a cache
  // read in practice rather than a second request.
  const project = useQuery({
    queryKey: ["project", projectId],
    queryFn: () => api<{ project: { projectType: string } }>(`/api/projects/${projectId}`),
  });
  const scenarioId = project.data?.project.projectType ?? null;
  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold text-white">{t.script}</h1>
      <WorkspaceTabs
        projectId={projectId}
        tabs={[
          { kind: "skeleton", label: scenarioDocumentLabel(t, scenarioId, "skeleton") },
          { kind: "strategy", label: scenarioDocumentLabel(t, scenarioId, "strategy") },
          {
            kind: "episode-scripts",
            label: scenarioDocumentLabel(t, scenarioId, "episodeScripts"),
            children: <EpisodeScriptsPanel projectId={projectId} />,
          },
        ]}
      />
    </div>
  );
}
