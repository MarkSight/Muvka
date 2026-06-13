"use client";

import { EpisodeScriptsPanel } from "@/components/EpisodeScriptsPanel";
import { WorkspaceTabs } from "@/components/WorkspaceTabs";
import { useI18n } from "@/lib/i18n/provider";
import { useParams } from "next/navigation";

/**
 * The script area: project-level planning workspaces and durable multi-episode
 * scripts share one peer tab set.
 */
export default function ScriptPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();
  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold text-white">{t.script}</h1>
      <WorkspaceTabs
        projectId={projectId}
        tabs={[
          { kind: "skeleton", label: t.skeleton },
          { kind: "strategy", label: t.strategy },
          {
            kind: "episode-scripts",
            label: t.episodeScripts,
            children: <EpisodeScriptsPanel projectId={projectId} />,
          },
        ]}
      />
    </div>
  );
}
