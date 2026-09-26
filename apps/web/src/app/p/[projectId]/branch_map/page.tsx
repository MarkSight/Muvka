"use client";

import { type BranchGraphData, BranchGraphEditor } from "@/components/branch/BranchGraphEditor";
import { BranchIntegrityPanel } from "@/components/branch/BranchIntegrityPanel";
import { BranchSimulator } from "@/components/branch/BranchSimulator";
import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "next/navigation";

const EMPTY_GRAPH: BranchGraphData = { nodes: [], edges: [] };

/** Branch map page for the snake_case stage id used by the scenario catalog. */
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
      <h1 className="text-20 font-medium text-fg-heading">{t.branchMapTitle}</h1>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-6">
          <BranchGraphEditor projectId={projectId} />
        </div>

        <div className="space-y-6">
          <div className="rounded-xl border border-line bg-panel p-4">
            <BranchSimulator graph={graph} />
          </div>
          <div className="rounded-xl border border-line bg-panel p-4">
            <BranchIntegrityPanel graph={graph} />
          </div>
        </div>
      </div>
    </div>
  );
}
