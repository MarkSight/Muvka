"use client";

import { type BranchGraphData, BranchGraphEditor } from "@/components/branch/BranchGraphEditor";
import { BranchIntegrityPanel } from "@/components/branch/BranchIntegrityPanel";
import { BranchSimulator } from "@/components/branch/BranchSimulator";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";

const EMPTY_GRAPH: BranchGraphData = { nodes: [], edges: [] };

/**
 * Branch map page — the dedicated workspace for visualizing, editing and
 * simulating the branch structure of a game video project. Combines the
 * DAG editor, simulator and integrity checker in a three-panel layout.
 */
export default function BranchMapPage() {
  const { t } = useI18n();
  const { projectId } = useParams<{ projectId: string }>();

  const graphQuery = useQuery({
    queryKey: ["workspace", projectId, "branch_graph"],
    queryFn: () =>
      api<{ workspace?: { content: string } }>(
        `/api/projects/${projectId}/workspaces/branch_graph`,
      ).then((res) => {
        if (!res.workspace?.content) return EMPTY_GRAPH;
        try {
          return JSON.parse(res.workspace.content) as BranchGraphData;
        } catch {
          return EMPTY_GRAPH;
        }
      }),
  });

  const graph = graphQuery.data ?? EMPTY_GRAPH;

  return (
    <div className="space-y-6">
      <h1 className="text-lg font-semibold text-white">{t.branchMapTitle}</h1>

      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        {/* Main panel: DAG editor */}
        <div className="space-y-6">
          <BranchGraphEditor projectId={projectId} />
        </div>

        {/* Side panel: simulator + integrity */}
        <div className="space-y-6">
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/30 p-4">
            <BranchSimulator graph={graph} />
          </div>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/30 p-4">
            <BranchIntegrityPanel graph={graph} />
          </div>
        </div>
      </div>
    </div>
  );
}
