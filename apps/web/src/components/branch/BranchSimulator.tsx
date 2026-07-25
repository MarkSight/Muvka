"use client";

import { useI18n } from "@/lib/i18n/provider";
import { ChevronRight, Play, RotateCcw } from "lucide-react";
import { useState } from "react";
import type { BranchGraphData, BranchNode } from "./BranchGraphEditor";

/**
 * Branch simulator — allows users to "play through" the branch graph by
 * selecting choices at decision points, simulating the interactive video
 * experience. Shows the current path and allows reset.
 */
export function BranchSimulator({ graph }: { graph: BranchGraphData }) {
  const { t } = useI18n();
  const [currentNodeId, setCurrentNodeId] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);

  const startNode = graph.nodes.find((n) => n.type === "start") ?? graph.nodes[0];
  const currentNode = graph.nodes.find((n) => n.id === currentNodeId);

  function startSimulation() {
    if (!startNode) return;
    setCurrentNodeId(startNode.id);
    setHistory([startNode.id]);
  }

  function selectChoice(targetNodeId: string) {
    setCurrentNodeId(targetNodeId);
    setHistory((prev) => [...prev, targetNodeId]);
  }

  function reset() {
    setCurrentNodeId(null);
    setHistory([]);
  }

  if (graph.nodes.length === 0) {
    return (
      <div className="text-sm text-zinc-600">
        {t.branchAddDecision}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-zinc-300">{t.branchSimulator}</span>
        <div className="flex gap-2">
          {!currentNodeId ? (
            <button
              type="button"
              onClick={startSimulation}
              className="flex items-center gap-1 rounded-md bg-green-600/20 px-2.5 py-1.5 text-xs text-green-300 hover:bg-green-600/30"
            >
              <Play className="h-3 w-3" />
              {t.branchSimulatePlay}
            </button>
          ) : (
            <button
              type="button"
              onClick={reset}
              className="flex items-center gap-1 rounded-md bg-zinc-600/20 px-2.5 py-1.5 text-xs text-zinc-300 hover:bg-zinc-600/30"
            >
              <RotateCcw className="h-3 w-3" />
              Reset
            </button>
          )}
        </div>
      </div>

      {/* Path history */}
      {history.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs text-zinc-500">
          {history.map((nodeId, i) => {
            const node = graph.nodes.find((n) => n.id === nodeId);
            return (
              <span key={nodeId} className="flex items-center gap-1">
                {i > 0 && <ChevronRight className="h-3 w-3 text-zinc-600" />}
                <span
                  className={
                    nodeId === currentNodeId ? "font-medium text-white" : "text-zinc-400"
                  }
                >
                  {node?.label ?? nodeId}
                </span>
              </span>
            );
          })}
        </div>
      )}

      {/* Current node state */}
      {currentNode && (
        <div className="rounded-lg border border-zinc-800 bg-zinc-900/50 p-4">
          <div className="mb-2 text-sm font-medium text-zinc-200">{currentNode.label}</div>

          {currentNode.type === "decision" && currentNode.choices && (
            <div className="space-y-2">
              <div className="text-xs text-zinc-500">{t.branchChoosePath}</div>
              {currentNode.choices.map((choice) => (
                <button
                  key={choice.id}
                  type="button"
                  onClick={() => selectChoice(choice.targetNodeId)}
                  className="block w-full rounded-md border border-amber-600/30 bg-amber-600/10 px-3 py-2 text-left text-xs text-amber-200 transition-colors hover:bg-amber-600/20"
                >
                  {choice.label}
                </button>
              ))}
            </div>
          )}

          {currentNode.type === "segment" && (
            <div className="text-xs text-zinc-400">
              Video segment · {(currentNode.episodeIds ?? []).length} episode(s)
              {/* Find outgoing edges */}
              {graph.edges
                .filter((e) => e.from === currentNode.id)
                .map((edge) => {
                  const next = graph.nodes.find((n) => n.id === edge.to);
                  return next ? (
                    <button
                      key={edge.to}
                      type="button"
                      onClick={() => selectChoice(edge.to)}
                      className="mt-2 flex items-center gap-1 text-blue-300 hover:text-blue-200"
                    >
                      <ChevronRight className="h-3 w-3" />
                      {t.branchContinueTo} {next.label}
                    </button>
                  ) : null;
                })}
            </div>
          )}

          {currentNode.type === "ending" && (
            <div className="rounded-md bg-purple-600/10 px-3 py-2 text-xs text-purple-300">
              {t.branchEnding} — {currentNode.label}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
