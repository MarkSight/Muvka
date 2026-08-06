"use client";

import { api } from "@/lib/api";
import { useI18n } from "@/lib/i18n/provider";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { GitBranch, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

/**
 * Branch graph data model — stored as a JSON document in script_workspace
 * with kind "branch_graph". The DAG structure defines decision points,
 * their choices, and the paths connecting them.
 */
export interface BranchNode {
  id: string;
  type: "start" | "decision" | "segment" | "ending";
  label: string;
  /** For decision nodes: the choices available. */
  choices?: BranchChoice[];
  /** For segment nodes: linked script_episode ids. */
  episodeIds?: number[];
  /** Depth level in the branch tree. */
  depth: number;
}

export interface BranchChoice {
  id: string;
  label: string;
  /** Target node id this choice leads to. */
  targetNodeId: string;
}

export interface BranchEdge {
  from: string;
  to: string;
  choiceId?: string;
}

export interface BranchGraphData {
  nodes: BranchNode[];
  edges: BranchEdge[];
}

const EMPTY_GRAPH: BranchGraphData = { nodes: [], edges: [] };

/**
 * Visual DAG editor for designing the branch structure of a game video
 * project. Users add decision points, define choices, connect paths,
 * and mark endings.
 */
export function BranchGraphEditor({ projectId }: { projectId: string }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [selectedNode, setSelectedNode] = useState<string | null>(null);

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

  const saveGraph = useMutation({
    mutationFn: (data: BranchGraphData) =>
      api(`/api/projects/${projectId}/workspaces/branch_graph`, {
        method: "PUT",
        json: { content: JSON.stringify(data, null, 2) },
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["workspace", projectId, "branch_graph"] });
    },
  });

  function addDecisionPoint() {
    const maxDepth = graph.nodes.reduce((max, n) => Math.max(max, n.depth), 0);
    const newNode: BranchNode = {
      id: `dp_${Date.now()}`,
      type: "decision",
      label: `${t.branchAddDecision} ${graph.nodes.filter((n) => n.type === "decision").length + 1}`,
      choices: [],
      depth: maxDepth + 1,
    };
    const updated = { ...graph, nodes: [...graph.nodes, newNode] };
    saveGraph.mutate(updated);
  }

  function addPath(fromNodeId: string) {
    const newNode: BranchNode = {
      id: `seg_${Date.now()}`,
      type: "segment",
      label: `${t.branchAddPath}`,
      episodeIds: [],
      depth: (graph.nodes.find((n) => n.id === fromNodeId)?.depth ?? 0) + 1,
    };
    const choice: BranchChoice = {
      id: `ch_${Date.now()}`,
      label: `${t.branchChoiceLabel}`,
      targetNodeId: newNode.id,
    };
    const updatedNodes = graph.nodes.map((n) =>
      n.id === fromNodeId ? { ...n, choices: [...(n.choices ?? []), choice] } : n,
    );
    const updated: BranchGraphData = {
      nodes: [...updatedNodes, newNode],
      edges: [...graph.edges, { from: fromNodeId, to: newNode.id, choiceId: choice.id }],
    };
    saveGraph.mutate(updated);
  }

  function removeNode(nodeId: string) {
    const updated: BranchGraphData = {
      nodes: graph.nodes.filter((n) => n.id !== nodeId),
      edges: graph.edges.filter((e) => e.from !== nodeId && e.to !== nodeId),
    };
    saveGraph.mutate(updated);
    if (selectedNode === nodeId) setSelectedNode(null);
  }

  function toggleEnding(nodeId: string) {
    const updatedNodes = graph.nodes.map((n) =>
      n.id === nodeId
        ? { ...n, type: (n.type === "ending" ? "segment" : "ending") as BranchNode["type"] }
        : n,
    );
    saveGraph.mutate({ ...graph, nodes: updatedNodes });
  }

  const nodeTypeStyles: Record<BranchNode["type"], string> = {
    start: "border-green-500 bg-green-500/10",
    decision: "border-amber-500 bg-amber-500/10 rotate-0",
    segment: "border-blue-500 bg-blue-500/10",
    ending: "border-purple-500 bg-purple-500/10",
  };

  if (graphQuery.isLoading) {
    return <div className="animate-pulse text-sm text-zinc-500">{t.loading}</div>;
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-sm text-zinc-400">
          <GitBranch className="h-4 w-4" />
          <span>{t.branchGraphEditor}</span>
        </div>
        <button
          type="button"
          onClick={addDecisionPoint}
          className="flex items-center gap-1 rounded-md bg-amber-600/20 px-2.5 py-1.5 text-xs text-amber-300 hover:bg-amber-600/30"
        >
          <Plus className="h-3 w-3" />
          {t.branchAddDecision}
        </button>
      </div>

      {/* DAG visualization */}
      <div className="min-h-[300px] rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
        {graph.nodes.length === 0 ? (
          <div className="flex h-64 items-center justify-center text-sm text-zinc-600">
            {t.branchAddDecision}
          </div>
        ) : (
          <div className="flex flex-wrap gap-3">
            {graph.nodes
              .sort((a, b) => a.depth - b.depth)
              .map((node) => (
                // The card holds its own action buttons, so the card itself
                // cannot be a <button> (nested buttons are invalid HTML). The
                // select affordance is a real <button> stretched behind the
                // content, which keeps it focusable and keyboard-operable.
                <div
                  key={node.id}
                  className={`group relative rounded-lg border px-3 py-2 text-xs transition-colors ${
                    nodeTypeStyles[node.type]
                  } ${selectedNode === node.id ? "ring-1 ring-white/40" : ""}`}
                >
                  <button
                    type="button"
                    aria-pressed={selectedNode === node.id}
                    onClick={() => setSelectedNode(node.id)}
                    className="absolute inset-0 cursor-pointer rounded-lg"
                  >
                    <span className="sr-only">{node.label}</span>
                  </button>
                  <div className="pointer-events-none relative font-medium text-zinc-200">
                    {node.label}
                  </div>
                  <div className="pointer-events-none relative mt-0.5 text-[10px] text-zinc-500">
                    {node.type === "decision" && `${node.choices?.length ?? 0} choices`}
                    {node.type === "segment" && `${node.episodeIds?.length ?? 0} episodes`}
                    {node.type === "ending" && t.branchEnding}
                  </div>
                  {/* Actions — above the stretched select button */}
                  <div className="absolute -right-1 -top-1 z-10 hidden gap-0.5 group-hover:flex">
                    {node.type === "decision" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          addPath(node.id);
                        }}
                        className="rounded bg-blue-600/80 p-0.5 text-white hover:bg-blue-500"
                        title={t.branchAddPath}
                      >
                        <Plus className="h-2.5 w-2.5" />
                      </button>
                    )}
                    {node.type !== "start" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleEnding(node.id);
                        }}
                        className="rounded bg-purple-600/80 p-0.5 text-white hover:bg-purple-500"
                        title={t.branchEnding}
                      >
                        <GitBranch className="h-2.5 w-2.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeNode(node.id);
                      }}
                      className="rounded bg-red-600/80 p-0.5 text-white hover:bg-red-500"
                    >
                      <Trash2 className="h-2.5 w-2.5" />
                    </button>
                  </div>
                </div>
              ))}
          </div>
        )}
      </div>

      {/* Edge list */}
      {graph.edges.length > 0 && (
        <div className="text-xs text-zinc-500">
          {graph.edges.length} connections ·{" "}
          {graph.nodes.filter((n) => n.type === "decision").length}{" "}
          {t.branchAddDecision.toLowerCase()}
        </div>
      )}
    </div>
  );
}
